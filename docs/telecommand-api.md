# 遥控 Runtime API（0.4.1，协议版本 1）

接口是本机受认证 JSON-RPC 2.0，不是 REST。所有调用带请求 id 和 protocolVersion=1。Model/Source/Session 的权威数据来自原综合库，Host 为每次调用提供经过真实身份校验的 scope。调用者不能传一个绝对路径来获得权限；业务操作使用综合库 resourceId。协议、固件及命令调用显式提供协议/固件资源 ID，不依赖遥控 UI 选择状态。

## Native 已实现的方法

| 分组 | 方法 |
| --- | --- |
| Runtime | runtime.hello / version / status / health / capabilities / shutdown |
| 协议 | tc.protocol.template / command.create / command.clone / command.remove / list / describe / open / close / validate / import / export / create / update |
| 分类 | tc.protocol.category.list / rename / remove（移至未分类，保留指令） |
| 指令 | tc.command.list / search / describe / preview / previewBatch / generate / decode / send / status / abort |
| BIN 工作集 | tc.bin.workset.openFile / openDirectory / list / refresh / remove / clear |
| BIN 资源 | tc.bin.list / import / describe / metadata.get / metadata.update / read / verify / decode / export / send |
| 固件/符号 | tc.firmware.select / describe / status、tc.symbol.search |
| 内存 | tc.memory.write.preview / generate、tc.memory.dump.preview / generate |
| 产物 | tc.artifact.create / list / describe / read / verify / decode / readback / export / send |
| 接口 | tc.interface.list / describe / check / review / update |
| 发送确认 | tc.send.prepare / review / confirm |

## 协议库整文件工作流

一份 JSON 是一个协议库，`commands` 可以为空。`tc.protocol.create {sourceId, relativePath, commands:[], categories:[]}` 创建合法空库，不要求第一条指令。

`tc.protocol.snapshot {protocolResourceId, offset, limit}` 分页读取完整指令定义及 categories。offset/nextOffset 是命令索引；limit 最大 20，单页另受 700 KB 内容预算约束。单条定义超出此预算会明确报错，不截断；大字段表另有 `tc.command.describe` 字段分页接口。

UI 的新增、复制、删除、分类变更先保留在整库草稿。`tc.protocol.update {protocolResourceId, expectedVersion, commandChanges, categories}` 原子保存。commandChanges 的项目为 `{commandId, definition}`（新增／替换完整定义）或 `{commandId, remove:true}`；只删最后一条也可保存。库级额外 JSON 元数据和未编辑的指令/字段保留。外部修改导致 VERSION_CONFLICT 或 PROTOCOL_CHANGED，保留 UI 草稿。

大批量变更使用 `tc.protocol.patch.begin {protocolResourceId, expectedVersion}`，然后按返回 uploadId 调用 `tc.protocol.patch.append {protocolResourceId, uploadId, commandChanges}`。最后 update/saveAs/export 带 uploadId 原子提交；append 不写协议文件。`tc.protocol.patch.cancel` 丢弃未提交的分段内容。每次 IPC 仍受 1 MiB 帧上限限制；同文档新的 begin 替换旧上传，累计暂存上限 64 MiB。Runtime 重启不恢复未提交上传，客户端仍可从自己的草稿重试，绝不自动写回。

`tc.protocol.destination {sourceId, relativePath}` 查询登记目录内的目标是否存在及当前版本。`tc.protocol.saveAs {protocolResourceId, expectedVersion, sourceId, relativePath, commandChanges?, categories?}` 另存完整 JSON。覆盖已有目标必须显式提供 overwrite=true 和 expectedTargetVersion；不解析目标来获取版本。另存成功后客户端重新绑定新 resourceId。`tc.protocol.export` 导出完整库为 JSON/XML/DOCX，也接受草稿 commandChanges/uploadId；默认不覆盖既有目标。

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

BIN metadata 使用 targetType=standard/dynamics、payloadSemantics=command_payload/full_datagram/unknown。列表明确 NOT_VERIFIED，不能当成完整性通过。read 按 offset/length 返回当前字节；verify 才执行完整内容身份检查。Bin import 是会复制的业务，先返回 IMPORT_REVIEW_REQUIRED、sourceVersion 和 destinationRoot，再由受控 UI 确认后提交；打开工作集不复制或删除源文件。

Native `runtime.requireCapabilities` 由 Host 依赖管理器调用，按需激活真实 TC 模块；没有创建 TM/Test 假服务。API 执行在独立业务线程，取消在读取循环和提交/发送检查点生效；已经提交的操作不可撤回。取消或超时不是自动重试的依据。

导入格式 XML 可能无法原样写回：describe 返回 sourceFormat/saveConvertsFormat；保存这种文档必须明确 confirmCanonicalConversion，或者导出新的标准 XML 文件，不静默覆盖成另一种格式。

## 发送状态

send/prepare 仅创建 PENDING_AUTH 请求。受控人工通道签署 Runtime 的 bindingMessage；普通 Agent confirm 参数不能生成操作密钥证明。原生 Runtime 在物理入口再次检查来源当前字节、协议版本、接口和绑定。相同 requestId 返回原记录或状态不确定，不能重新发射。

状态包括 PENDING_AUTH、AUTH_REJECTED、CANCELLED、LOCAL_SENDING、LOCAL_UDP_WRITTEN、LOCAL_SEND_FAILED、STATE_UNCERTAIN。abort 仅取消尚未发出的请求，不能撤回 UDP。LOCAL_UDP_WRITTEN 不表示设备执行成功；设备结果始终 UNKNOWN，直到未来有设备确认能力。

默认真实接口关闭；允许的仿真目标为 loopback。只有操作者通过 Profile 配置显式启用 allowReal，且通过受控人工通道审核真实接口配置后，才能配置真实目标。本轮测试不会启用或发送真实目标。
