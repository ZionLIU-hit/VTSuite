# VTC API / Agent Tool 增补与专项验收

## 分支与核对基线

- 固定核对提交：`625fbeac7df7fe7cc7ca69290d8dfbef1a779ebb`。
- 实际开发起点：`ecdaabeffbb2698210f5e836ad7619748d3166d7`，远端 `codex/fix/vtsuite-vtc-exact-interactions`。开始时工作区干净；该提交的 81 个文件后续修复全部继承，没有退回固定基线重写。
- 本轮分支：`codex/feature/vtsuite-tc-agent-api`。独立 worktree：`VTSuite-tc-agent-api-20261030`，位于既有 codexWorkTree 目录。
- 仅本地提交；按本轮要求不推送、不合并 main，不升级日常 Desktop，不修改 VTP/VTM 或旧 VTC。
- [73 个基线 API、后续 API 及全部 Tools 的逐项映射](tc-api-tool-audit.md)，可用 `node scripts/audit-telecommand-api.mjs` 重新生成。表中源码存在与本轮实际运行通过分别标注。

## 六个新工具与数据流

| 工具 | 行为 | 权限/副作用 |
| --- | --- | --- |
| `vtsuite_tc_command_prepare_by_name` | 在明确的当前型号协议中按完整名称检索，分页找候选，重名返回 `COMMAND_AMBIGUOUS` 及候选 ID；明确 ID 后读取字段并调用 `tc.command.preview` | 不自动猜值，不读取 GUI 最近输入，不生成发送请求。缺参数/值错误时返回字段及 Native 错误，便于填写重试；前 200 字段外继续用既有 `command_describe` 分页。 |
| `vtsuite_tc_memory_generate` | 明确 firmwareResourceId、firmwareVersion、唯一 symbolId/qualifiedName，调用 `tc.memory.write/dump.generate` | 地址解析、修改值校验、下卸长度校验、拆包和编码均由旧 Core 实现；Host 登记生成产物，按 Native 顺序返回 resourceId、physicalIndex、`sent:false`，不群发。 |
| `vtsuite_tc_protocol_edit_propose` | 对整个已登记 JSON 库产生指令新增/替换/删除、字段修改、分类草稿与逐路径 diff；使用 `protocol.validate` 验证候选整库 | 原 JSON 不写入。草稿保存在 Runtime Profile 状态目录的 `agent-proposals/<modelId>/<draftId>.json`，不是第二份型号库。支持 Host/Runtime 重启后读取；无效草稿同样保留。 |
| `vtsuite_tc_protocol_edit_apply` | 加载固定草稿，申请 DSH 正式 `approval.request`，仅 `allowed-once` 后走 `tc.protocol.update` 原子提交 | 没有审批服务、拒绝、取消或超时均不能提交；`approved:true` 无效。审批展示型号、资源、实际路径、版本和 diff。版本或来源路径变化即冲突，即使字节相同也必须重新提议；旧草稿保留。XML 不自动转换。 |
| `vtsuite_tc_send_status` | 只读调用 `tc.command.status` | 与 `tc.send.review` 共用同一原生持久请求查询分支；不会推进发送状态。长 HEX 留在事件/请求原记录中。 |
| `vtsuite_tc_event_describe` | 经公共 EventsService 调用 `event.describe` | 读取发送时持久化的完整 `commandHex`、通信 `hex` 和详情，不重读后来变化的 BIN；真实型号隔离。 |

默认遥控 Tools 为 **25** 个：原 20 个保留 19 个、增加 6 个；原 `send_confirm` 从普通 Agent 注册中移除。`tc.send.confirm` Native API 和既有 UI 操作者通道保留，最终物理入口仍校验 Runtime HMAC 人工凭据、绑定参数/字节/目标/期限和持久 requestId。普通 Agent 不能通过 Host 通用入口调用协议写入、固件选择、GUI 最近输入或物理确认。真实目标修改继续受 Native 独立人工门禁约束。

查询、草稿、生成、申请发送四层分开：新工具不调用 send.confirm；生成只产生 BIN；send_prepare 只产生 PENDING_AUTH；`LOCAL_UDP_WRITTEN` 仅表示本机写入，`deviceResult` 仍为 `UNKNOWN`。

## GUI 最近输入

新增 `tc.command.inputs.get/put/clear` 是用户指定的命名入口，Native 分别转到后续修复已有的 `tc.command.values.get/update/clear`。79 个 tc.* 接口中这三个没有新建存储。现有 values API 保留，GUI Controller 已改用 inputs 名称。

Profile/modelId、协议 resourceId、commandId、字段名称和兼容签名继续共同隔离最近输入；put 仍需 `bindings`，原始字符串 `-`、`0x` 可以暂存。协议改字段类型/名称不错误回填；重启恢复只恢复输入，不恢复预览或授权。协议 JSON 不因暂存改写。这些接口不注册为 Agent 工具。

```json
{
  "method": "tc.command.inputs.put",
  "params": {
    "protocolResourceId": "<已登记协议resourceId>",
    "commandId": "TC-DEMO",
    "values": { "Value": "0x" },
    "bindings": {
      "Value": { "input_type": "uint16", "data_type": "uint16Inv", "input_mode": "parameter" }
    }
  }
}
```

此处是 Native JSON-RPC 参数形状，Host 注入真实型号 scope，不允许调用方伪造。bindings 应来自当前实际定义；示例 uint16Inv 仅适用于小端输出字段。

## 调用示例

```json
{"tool":"vtsuite_tc_command_prepare_by_name","arguments":{"protocolResourceId":"<当前型号协议resourceId>","commandName":"测试指令","parameters":{"Mode":1,"Value":7}}}
```

若重名，使用返回候选中的 commandId 再调用；非法值返回 Native 状态及字段信息，不返回可发送预览。成功返回实际 HEX、payloadHash、协议版本及 `sent:false`。

```json
{"tool":"vtsuite_tc_memory_generate","arguments":{"protocolResourceId":"<当前型号协议resourceId>","commandId":"<内存修改指令ID>","firmwareResourceId":"<已登记固件resourceId>","firmwareVersion":"<symbol_search返回的当前指纹>","operation":"write","operations":[{"qualifiedName":"NavSensorCalib.theta0_sum[0]","value":18}]}}
```

```json
{"tool":"vtsuite_tc_protocol_edit_propose","arguments":{"protocolResourceId":"<整个JSON库resourceId>","expectedVersion":"<已读取协议版本>","changes":[{"commandId":"TC-DEMO","commandPatch":{"description":"新的说明"},"fieldEdits":[{"index":1,"patch":{"unit":"V"}}]}]}}
```

```json
{"tool":"vtsuite_tc_protocol_edit_apply","arguments":{"draftId":"<propose返回的draftId>","expectedVersion":"<草稿固定版本>"}}
```

分类列表可通过 categories 修改；使用中的分类需要同时以 commandPatch.category 移动关联指令。diff 以 Native 验证返回的实际分类为准，不会报告实际未发生的分类删除。每项 changes 只出现一次 commandId；完整 definition 表示明确替换该指令，局部修改推荐使用 commandPatch/fieldEdits 以保留其他属性。

```json
{"tool":"vtsuite_tc_send_status","arguments":{"requestId":"<实际请求ID>"}}
{"tool":"vtsuite_tc_event_describe","arguments":{"eventId":"<event_query返回的事件ID>"}}
```

## 固件查询修复

旧分支查询非当前固件时隐式调用 firmware.select 并写 tc_state。本轮改为独立查询解析上下文；只显式 `tc.firmware.select` 持久更新当前选择。相同型号可查询另一固件而不改变 UI 当前固件；指纹按实际字节保留和核对。固件变化后携带旧 firmwareVersion 的请求失败，旧 symbolId/qualifiedName 不能跨版本使用。若同时提供 symbolId 与 qualifiedName，两者必须指向同一符号；同名仍不唯一时返回 SYMBOL_AMBIGUOUS。

没有修改 DwarfParser、端序处理或旧 VTC 的编码/内存拆包算法。测试使用项目已有真实 ARM ELF，加上受控的重复符号描述符单元测试；**没有 BM3883/SPARC big-endian a.out 的本轮真实样本，不宣称支持或验收通过**。

## 本轮定向验证

编译为 Windows Release，Qt 6.11.1 / MinGW GCC 13.1 / CMake 3.30.5。依赖安装使用 frozen lockfile、offline，未改锁文件。

| 检查 | 结果 | 证据与具体范围 |
| --- | --- | --- |
| `pnpm typecheck` | PASS | Host、工具参数、GUI inputs 调用和测试类型检查。 |
| `node scripts/build.mjs` | PASS | 官方 Host/Client 打包；没有部署到日常 Profile。 |
| `tc-agent-workflows.test.ts` + `tc-editor-state.test.ts` + `memory-operation-summaries.test.ts` | 18/18 PASS，0 跳过 | 包括其导入的原工具两项回归；真实 Native Runtime，同名指令、非法/缺失值、DSH 正式审批 seam 的受控允许/拒绝、原文件不改写、JSON/XML 边界、草稿重启/冲突/跨型号、501 字段分页、独立 UI/Agent 上传、同字节路径重映射、固件查询不切换、版本失效、有序多 BIN、GUI 输入重启及事件真实字节追溯。 |
| `telecommand-native.test.ts` 按名称过滤 | 5/5 PASS | recent command inputs、BIN metadata 工作集、持久发送审核/重启幂等、文件/接口/预览/期限/取消/超长拒绝、长协议字段补丁。其余不相关测试未执行，不把未执行计作通过。 |
| CTest `symbol_identity / send_gate / memory_symbols` | 3/3 测试程序 PASS | 同一查询匹配器中的受控重名消歧/ID与名称交集；发送失败与重启状态不确定不重发；既有 Native 内存算法回归。未运行其他不相关 CTest。 |
| 最小 Runtime smoke | 1/1 PASS | 只运行 packaged-dependencies handshake/health/version/graceful-stop 测试，PATH 仅 Windows 系统目录，实际构建的 EXE 使用随目录 DLL。 |

执行命令：

```powershell
pnpm install --offline --frozen-lockfile
pnpm typecheck
node scripts/build.mjs
node --import tsx --test tests/tc-agent-workflows.test.ts tests/tc-editor-state.test.ts tests/memory-operation-summaries.test.ts
node --import tsx --test --test-name-pattern='recent command inputs|persistent send authorization|changed files/configuration|long protocol field patches|BIN worksets are metadata-only' tests/telecommand-native.test.ts
ctest --test-dir .local/native-release -R '^(symbol_identity|send_gate|memory_symbols)$' --output-on-failure
node --import tsx --test --test-name-pattern='real native Runtime handshake' tests/runtime-ipc.test.ts
```

Native 构建复用 scripts/Build-Native.ps1，显式传 QtRoot、CompilerBin、CMakeCommand、NinjaCommand 和新的 .local/native-release；没有复用其他 worktree 的构建目录。测试中唯一实际发送使用临时 127.0.0.1 接收端；拒绝授权零发送，确认一次后重复 requestId 和 Runtime 重启仍只有一份数据报。事件详情在 BIN 被改写后仍返回原发送 HEX。

## 边界与未验证项

- 所列定向测试没有失败项；没有执行全量测试、整套 GUI 或外部云端 Agent 回合，不以源码和受控审批 seam 测试冒充实际点击 DSH 审批窗口。
- 草稿 apply 复用本机正式 approval 服务；服务缺失即拒绝，不接受前端/Agent 布尔值作为批准。审批框实际人工体验留待安装后的验收。
- 分段草稿保留 1 MiB IPC 边界；每条 commandChange 最大 600000 字节，累计沿用 Native 64 MiB。超限保存无效草稿并报错，不覆盖协议。既有 command.describe 字段分页及原生 fieldEdits API 没有删除；本轮新增 Agent 组合工具不宣称支持无限大的单条定义。
- 本轮不制作新安装包、不修改版本号、不安装或重启日常 Desktop；提供本 worktree 的 Release Runtime 及 Host 构建结果用于后续集成。现有离线 Bundle 的正式更新另行验收。
- 没有真实设备发令，没有 BM3883/SPARC a.out 真样本验收；没有变更 VTP/VTM、原型号资料、DSH 会话、catalog 或插件配置。
