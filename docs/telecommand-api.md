# 遥控 Runtime API（0.4.2，协议版本 1）

接口是本机受认证 JSON-RPC 2.0，不是 REST。所有调用带请求 id 和 protocolVersion=1。Model/Source/Session 的权威数据来自原综合库，Host 为每次调用提供经过真实身份校验的 scope。调用者不能传一个绝对路径来获得权限；业务操作使用综合库 resourceId。协议、固件及命令调用显式提供协议/固件资源 ID，不依赖遥控 UI 选择状态。

## Native 已实现的方法

| 分组 | 方法 |
| --- | --- |
| Runtime | runtime.hello / version / status / health / capabilities / shutdown |
| 协议 | tc.protocol.template / command.create / command.clone / command.remove / list / describe / open / close / validate / import / export / create / update |
| 分类 | tc.protocol.category.list / rename / remove（移至未分类，保留指令） |
| 指令 | tc.command.list / search / describe / preview / previewBatch / generate / decode / send / status / abort |
| 最近输入（GUI） | tc.command.inputs.get / put / clear；已有 tc.command.values.get / update / clear 保留 |
| BIN 工作集 | tc.bin.workset.openFile / openDirectory / list / refresh / remove / clear |
| BIN 资源 | tc.bin.list / import / describe / metadata.get / metadata.update / read / verify / decode / export / send |
| 固件/符号 | tc.firmware.select / describe / status、tc.symbol.search |
| 内存 | tc.memory.write.preview / generate、tc.memory.dump.preview / generate |
| 产物 | tc.artifact.create / list / describe / read / verify / decode / readback / export / send |
| 接口 | tc.interface.list / describe / check / review / update |
| 发送确认 | tc.send.prepare / review / confirm |
| 事件 Native API | event.query / subscribe / describe / export.options / export |

## 协议库整文件工作流

一份 JSON 是一个协议库，`commands` 可以为空。`tc.protocol.create {sourceId, relativePath, commands:[], categories:[]}` 创建合法空库，不要求第一条指令。

`tc.protocol.snapshot {protocolResourceId, offset, limit}` 分页读取完整指令定义及 categories。offset/nextOffset 是命令索引；limit 最大 20，单页另受 700 KB 内容预算约束。单条定义超出此预算会明确报错，不截断；大字段表另有 `tc.command.describe` 字段分页接口。

UI 的新增、复制、删除、分类变更先保留在整库草稿。`tc.protocol.update {protocolResourceId, expectedVersion, commandChanges, categories}` 原子保存。commandChanges 的项目为 `{commandId, definition}`（新增／替换完整定义）或 `{commandId, remove:true}`；只删最后一条也可保存。库级额外 JSON 元数据和未编辑的指令/字段保留。外部修改导致 VERSION_CONFLICT 或 PROTOCOL_CHANGED，保留 UI 草稿。

大批量变更使用 `tc.protocol.patch.begin {protocolResourceId, expectedVersion}`，然后按返回 uploadId 调用 `tc.protocol.patch.append {protocolResourceId, uploadId, commandChanges}`。最后 update/saveAs/export 带 uploadId 原子提交；append 不写协议文件。`tc.protocol.patch.cancel` 丢弃未提交的分段内容。每次 IPC 仍受 1 MiB 帧上限限制；同文档新的 begin 替换旧上传，累计暂存上限 64 MiB。Runtime 重启不恢复未提交上传，客户端仍可从自己的草稿重试，绝不自动写回。

`tc.protocol.destination {sourceId, relativePath}` 查询登记目录内的目标是否存在及当前版本。`tc.protocol.saveAs {protocolResourceId, expectedVersion, sourceId, relativePath, commandChanges?, categories?}` 另存完整 JSON。覆盖已有目标必须显式提供 overwrite=true 和 expectedTargetVersion；不解析目标来获取版本。另存成功后客户端重新绑定新 resourceId。`tc.protocol.export` 默认不带 `commandIds`，因此导出完整库为 JSON/XML/DOCX；资源树的单项/分类导出可提供非空 `commandIds` 选出对应定义。两者同时提供时，Runtime 先将 `commandChanges`（或 `uploadId` 暂存的草稿变更）应用到打开的协议候选集，再按 `commandIds` 筛选。导出的子集保留原协议 JSON 顶层 metadata 和对应类别祖先，不写回源协议；目标存在时拒绝覆盖，文件写入原子提交。commandIds 必须精确属于当前协议的草稿候选集、不可重复；空数组或未知 ID 会明确失败。

协议导入的合并、冲突选择、重读与撤销作用于当前整库草稿；来源只登记引用，不自动复制或覆盖原文件。最终保存仍走上述同一 Native API。

`tc.bin.import` 接受已登记 BIN 文件或目录：目录复制导入限制单批 500 个文件、64 MiB 总量和 1000 条物理指令，先返回目标位置/冲突/源版本供 UI 审核，再确认复制。显式导入需要读取 payload；`workset.openDirectory/list/refresh` 仍只读取元数据。目录中的每个文件先经型号资源范围解析，复制使用已有 CommandSetService 的原子提交。

`tc.firmware.status` 返回 Runtime 唯一持久选择、解析状态、真实文件元数据和符号数，不因查询自动解析固件；`tc.firmware.select {firmwareResourceId, forceReparse?}` 显式解析。`tc.symbol.search` 支持 offset/limit/nextOffset。内存请求可携带 firmwareVersion；符号或固件字节改变时旧请求失效，即使 Runtime 重启，也必须明确重新解析，不能悄悄用新符号替换旧选择。

公共事件 category=business 表示发令、真实判读与告警；diagnostic 表示普通系统诊断。界面默认 business。发送事件保存当时的 commandName/commandId/parameters/commandHex/hex/target 和状态；列表将大字段延迟到 describe，历史详情不重新读取源 BIN。`hex` 是该请求的通信报文字节快照，只有 LOCAL_UDP_WRITTEN 记录表明本机完成 UDP 写入。

公共事件 `event.query / describe / subscribe / export` 已接入真实 SQLite。subscribe 按 after 游标增量查询；query 支持 latest/before 历史分页，以及 type/status/from/to/category。query/subscribe 列表省略 details.hex，并以 detailsDeferred=true 标记；完整实际字节通过 event.describe 按需读取。export 仍实际写出包含完整详情的 JSONL 文件，不只是返回一页数据。Host 公共服务和 React 面板已提供，完整 UI 装配与视觉验收在 M6/M7 进行。

## 核心参数示例

```json
{"method":"tc.command.preview","params":{"modelId":"<当前型号>","protocolResourceId":"vts1.<综合库资源标识>","commandId":"TCKR20","parameters":{"参数名称":1},"byteOffset":0,"byteLength":4096,"protocolVersion":1}}
```

上例省略仅由可信 Host 注入的 scope、deadlineUtcMs。预览返回实际 HEX 范围、totalBytes、payloadHash、checksumKnown/checksumValid、原编码器提供的 fieldMap 和协议内容版本。长 HEX 按 byteOffset/byteLength 读取，不由前端计算字段范围。

协议定义保留 VTC 数据格式：字段数组叫 `parameters`，封装位于 `format` 或 `command_packet_template.compiled_format`。不要误用顶层 `fields`、packet_id。命令 describe 支持 fieldQuery（全量字段搜索）及 fieldOffset/fieldLimit 并返回完整 fieldCount；编辑使用 `tc.protocol.update` 的 fieldEdits 和 expectedVersion，可局部更新未全部载入的长协议。fieldEdits 支持 update/insert/remove，commandPatch 修改名称/分类等定义字段。

### 最近输入：与协议定义分开

`tc.command.values.get/update/clear` 在 Host 通过当前型号的真实 Catalog scope 校验 `protocolResourceId` 后才可调用。运行时复用 VTC 的 C++ `CommandValueStore`，以 Profile 内 Runtime 状态、`modelId`、已登记 resourceId（其身份包含 `sourceId+relativePath`）、`commandId` 和字段名隔离。协议文件名重名不会串值；不按行号恢复。

`get` 返回最近存过的 `values` 和配套 `bindings`。`update` 接收原始输入文本和每字段的兼容签名；Runtime 再与当前打开协议的真实字段对照。只有字段名称唯一且 `input_type`、Core解析的数据类型和 `input_mode` 均匹配时才能恢复。fixed 常量不存最近值；歧义字段不恢复，类型改动后旧值不会套到新字段。传空字符串会保留为用户输入的原始文本，适用于编辑到一半后自动暂存；最近值不写进协议 JSON。写失败返回 `COMMAND_VALUES_WRITE_FAILED`，不会把没有成功写入的值报告为已保存。`clear` 清除所指定型号/协议/指令的最近值，不改协议定义。

```json
{
  "method": "tc.command.values.get",
  "params": {
    "modelId": "<活动型号>",
    "protocolResourceId": "vts1.<型号库已登记的协议文件resourceId>",
    "commandId": "TC-DEMO",
    "protocolVersion": 1
  }
}
```

一条更新的形状如下；Host 注入的 `scope` 略去：

```json
{
  "method": "tc.command.values.update",
  "params": {
    "modelId": "<活动型号>",
    "protocolResourceId": "vts1.<型号库已登记的协议文件resourceId>",
    "commandId": "TC-DEMO",
    "values": { "Mode": "  ", "Value": "1e" },
    "bindings": {
      "Mode": { "input_type": "uint08", "data_type": "uint08", "input_mode": "parameter" },
      "Value": { "input_type": "uint16", "data_type": "uint16Inv", "input_mode": "parameter" }
    },
    "protocolVersion": 1
  }
}
```

`bindings.data_type` 是 Native Core 的有效输出/线型，可能含端序后缀（如 `uint16Inv`）。它用于防止保存期间客户端编辑草稿的字段签名冒充磁盘版本。正常值变化自动防抖写入；失焦、指令切换、窗口隐藏/退出时 flush。若定义草稿仍有变化，只暂存和已保存基线定义兼容的字段；保存新定义后再存新签名的输入。放弃编辑会重载基线定义及其最近值。重启后恢复输入不恢复HEX预览、发送授权或待执行请求。

普通 required 参数缺值（包含空字符串）在 `tc.command.preview`/`tc.send.prepare` 会返回 `PARAMETER_REQUIRED`。Native Adapter 会在本次请求副本中禁用可选普通字段的旧 `definition_default/input_value` fallback；协议文件及编码算法本身不会因此被重写。fixed、checksum 和 computed length 继续由原 Core 语义处理。

BIN metadata 使用 payloadSemantics=command_payload/full_datagram/unknown。旧版 targetType 仅用于兼容历史数据。新调用从 tc.interface.list 取得可用组合的 interfaceId 和配置 revision，准备发送时传入 interfaceId 与 interfaceRevision。新型号初始列表为空。列表明确 NOT_VERIFIED，不能当成完整性通过。read 按 offset/length 返回当前字节；verify 才执行完整内容身份检查。Bin import 是会复制的业务，先返回 IMPORT_REVIEW_REQUIRED、sourceVersion 和 destinationRoot，再由受控 UI 确认后提交；打开工作集不复制或删除源文件。

Native `runtime.requireCapabilities` 由 Host 依赖管理器调用，按需激活真实 TC 模块；没有创建 TM/Test 假服务。API 执行在独立业务线程，取消在读取循环和提交/发送检查点生效；已经提交的操作不可撤回。取消或超时不是自动重试的依据。

导入格式 XML 可能无法原样写回：describe 返回 sourceFormat/saveConvertsFormat；保存这种文档必须明确 confirmCanonicalConversion，或者导出新的标准 XML 文件，不静默覆盖成另一种格式。

## 发送状态

send/prepare 仅创建 PENDING_AUTH 请求。受控人工通道签署 Runtime 的 bindingMessage；普通 Agent confirm 参数不能生成操作密钥证明。原生 Runtime 在物理入口再次检查来源当前字节、协议版本、接口和绑定。相同 requestId 返回原记录或状态不确定，不能重新发射。

状态包括 PENDING_AUTH、AUTH_REJECTED、CANCELLED、LOCAL_SENDING、LOCAL_UDP_WRITTEN、LOCAL_SEND_FAILED、STATE_UNCERTAIN。abort 仅取消尚未发出的请求，不能撤回 UDP。LOCAL_UDP_WRITTEN 不表示设备执行成功；设备结果始终 UNKNOWN，直到未来有设备确认能力。

非回环目标通过型号接口配置，保存后按接口启用状态使用。旧版 Profile 中的 allowReal 不再生效。仿真接口仍限回环地址。Agent 不能代替操作者批准发送。

## 0.4.2 最近输入与单项协议导出

本附录记录 VTSuite 0.4.2 新增/收紧的 Host→Runtime 调用。VTSuite Host 负责注入活动型号的 `scope`；下面 JSON 中省略 Native IPC 层的 scope、deadline、JSON-RPC id 与 protocolVersion 信封。调用方仍必须给出当前型号已经登记的 `resourceId`。

### 指令最近输入

Native Runtime 的 `tc.command.values.get`、`tc.command.values.update`、`tc.command.values.clear` 复用 TC Core 的 `CommandValueStore`，最近值不写入协议库 JSON：

```json
{
  "method": "tc.command.values.get",
  "params": {
    "modelId": "<活动型号>",
    "protocolResourceId": "vts1.<当前型号已登记协议resourceId>",
    "commandId": "TC-DEMO"
  }
}
```

返回 `{status:"OK", values:{...}, bindings:{...}}`。`values` 保存原始输入文本；`bindings` 是每个最近值与当前定义核对的签名。写入需要同时传签名：

```json
{
  "method": "tc.command.values.update",
  "params": {
    "modelId": "<活动型号>",
    "protocolResourceId": "vts1.<当前型号已登记协议resourceId>",
    "commandId": "TC-DEMO",
    "values": { "Mode": "  ", "Value": "1e" },
    "bindings": {
      "Mode": { "input_type": "uint08", "data_type": "uint08", "input_mode": "parameter" },
      "Value": { "input_type": "uint16", "data_type": "uint16Inv", "input_mode": "parameter" }
    }
  }
}
```

签名核对同时要求字段名称唯一、`input_type`、Core 的有效 `data_type` 与 `input_mode` 完全一致。`data_type` 可能含有效小端类型后缀，如 `uint16Inv`。不匹配返回 `FIELD_DEFINITION_CHANGED`；未知字段返回 `FIELD_NOT_FOUND`；重名字段返回 `FIELD_IDENTITY_AMBIGUOUS`。文件保存失败返回 `COMMAND_VALUES_WRITE_FAILED`。Store 按 Runtime Profile / 型号 / 登记协议 resourceId / commandId 组织，绝不依赖 JSON basename、数组行号或普通 browser `localStorage`。

`clear` 请求示例：

```json
{"method":"tc.command.values.clear","params":{"modelId":"<活动型号>","protocolResourceId":"vts1.<当前型号已登记协议resourceId>","commandId":"TC-DEMO"}}
```

clear 仅删除这个协议资源中指定 ID 的最近输入；它不改定义 JSON。保存草稿删除指令后 Host 清理旧 ID 的输入范围。无最近输入时普通参数保持空；恢复输入不恢复旧预览、授权或发送请求。

### 选择指令与整库草稿导出

普通协议导出不传 `commandIds`，默认整库。资源树里的单指令/分类导出需传已选择的 IDs；同时可传当前尚未保存的 `commandChanges` 或大草稿 `uploadId`。Runtime 先基于当前已打开协议构造候选定义集，再按 `commandIds` 精确筛选，因此新建/改名草稿里的指令也可以导出。

```json
{
  "method": "tc.protocol.export",
  "params": {
    "modelId": "<活动型号>",
    "protocolResourceId": "vts1.<当前型号已登记协议resourceId>",
    "expectedVersion": "<当前打开协议版本>",
    "commandIds": ["TC-DEMO"],
    "commandChanges": [
      { "commandId": "TC-DEMO", "definition": { "command_id": "TC-DEMO", "name": "修改后的名称", "parameters": [] } }
    ],
    "sourceId": "<当前型号登记的导出目录sourceId>",
    "relativePath": "导出/TC-DEMO.json",
    "format": "json"
  }
}
```

`commandIds` 必须非空、互不重复，并精确指向候选集中的指令；整库导出时省略它。commandId 集合与定义草稿可同时传，`expectedVersion` 仍防止从已过期协议版本导出。筛选导出包含被选定义的顶层元数据和类别祖先；JSON/XML/DOCX 均使用已有 Core 导出器，写入已登记的新目标文件，目标已存在会报错且不会覆盖。源协议不被这次复制导出修改。超限草稿沿用 `tc.protocol.patch.begin/append` 的 Runtime 暂存，再以 `uploadId` 导出；分段上传不写源协议文件。

### 事件 JSONL 目标

Native 的 `event.export.options {modelId}` 返回当前 scope 中有效的“试验数据”目录和默认选择。Native 的 `event.export` 接收 `modelId`、`category`、`fileName`、`destination:{sourceId,relativePath}`；Host UI 的 `export.resolve {directory}` 把目录选择器给出的路径转成登记来源身份。一个实际 Host UI 请求形状如下：

```json
{
  "operation": "export",
  "arguments": {
    "modelId": "<活动型号>",
    "category": "business",
    "fileName": "TC-01_事件记录_20300102_030405.jsonl",
    "destination": { "sourceId": "<已登记试验数据目录>", "relativePath": "事件记录" }
  }
}
```

`sourceId + relativePath` 在写入前会重新按当前型号 scope 解析；撤销登记、跨型号路径、相对目录越界、非法文件名和同名目标都会明确失败。Native 通过 QSaveFile 分页写入完整筛选结果和延迟加载的历史实际报文字节。失败没有任何回退位置；`events.sqlite` / Runtime state 目录没有因导出位置修复而迁移。

## Agent API 增补核对

本轮以 625fbea 为固定核对点、继承 ecdaabe 后续修复。新增六个工具的 API 组合、操作者审批及权限见 [专项报告](tc-agent-api-validation.md)，全部 Native API/Tools 逐项映射见 [清单](tc-api-tool-audit.md)。普通 Agent 不再注册 send_confirm；发送仍需既有 Runtime 操作者通道。GUI inputs 的 get/put/clear 复用上文 values 存储与 bindings，不引入第二套最近输入存储。
