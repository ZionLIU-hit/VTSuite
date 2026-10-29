# VTSuite 0.4.2：VTC 控件与交互对照

本报告记录固定源码、实现映射和当前实际证据。按本轮标准，“字段长得相似”或自动化测试通过不能代替原 VTC 工作方式的对照；在用户亲自核对前，本报告**不把 VTC 界面与交互标记为 1∶1 验收通过**。

| 项目 | 固定值 |
| --- | --- |
| 仓库 | `ZionLIU-hit/VTSuite` |
| 本轮分支 | `codex/fix/vtsuite-vtc-exact-interactions` |
| VTSuite 基线 | `625fbeac7df7fe7cc7ca69290d8dfbef1a779ebb` |
| VTSuite 版本 | `0.4.2` |
| 原 VTC 对照来源 | `ZionLIU-hit/Vibe-Testing`，`293db5c50d8fbe98d73911e1f56af7cb407313e4` |
| 主要原生界面 | `Software/VTController_1.1/src/app/MainWindow.cpp` 中的 `CommandDefinitionEditor`、资源树、生成、解析和内存工作区 |

开发只在本轮独立 worktree 继续。原 VTC 仓库没有修改；发送仍经过 TC Core、Runtime 最终门禁、人工审核和公共事件记录。整库定义文件、生成页最近输入及发送请求分别保存，不相互冒充。

## VTC 控件与 VTSuite 对应实现

| 原 VTC 区域／控件 | VTSuite 0.4.2 对应行为 | 交互和数据边界 |
| --- | --- | --- |
| `MainWindow` 资源树 | 型号库统一登记协议 XML/JSON、BIN 文件/目录与固件；遥控侧显示已登记协议及按需打开的 BIN 工作集 | 登记引用、BIN 复制导入、打开协议和加入工作集各自明确；不会为打开引用复制或预解析所有文件。协议/BIN 右键菜单按资源类型分开。 |
| 协议类别／指令树 | 紧凑的层级分类；名称与 ID 同一行；支持折叠、选择、搜索、Ctrl/Shift 多选、选区右键及批量操作 | 新建/复制/删除指令和类别移动/复制先更新整库草稿，只有保存整库才写入 JSON。单项或类别导出有自己的选择范围，不随整库导出混用。 |
| BIN 工作集树 | 根据登记来源和相对路径展示目录层级；文件、目录及多选操作分开 | BIN 元数据列表不读全量 payload；打开、解析、完整性验证、发送按用户动作读取。发送目标和内容语义在 BIN 资源操作设置中。 |
| 原 `CommandDefinitionEditor` 基本信息 | 指令 ID、名称、分类、发送目标、版本、启用状态、说明和生成器类型 | 普通字段名称、目标和生成规则存入所选指令定义；ID 修改保存成同库中的新 ID 定义加旧 ID 移除。编辑本身不直接写盘。 |
| 原 `CommandDefinitionEditor` 包格式 | 内联包头控件展示包含头标志、包识别、控制字、块类型；高级入口编辑固定长度、保留区填充、校验长度等结构字段 | 不把 JSON 文本当成协议定义编辑器；仍调用既有 Core 校验、编码与 XML/JSON/DOCX 导出。未保存格式字段随整库草稿保存或放弃。 |
| 原 `protocolFields` 表 | 八列：参数名称、数据类型、定义输入/常量、字节序、输出/工程值、单位、必填、备注 | 普通业务输入在生成页录入；定义表不再把 `definition_default` 当成本次输入。协议常量、查值、位域、范围、校验和与自动长度仍按定义编辑。未知 metadata 保留。列宽、表头、内部滚动、字段增删/复制/排序和右键操作保留。Ctrl+F 是临时字段查找，不增加常驻全宽搜索区。 |
| 原 VTC 生成参数表 | 五列：参数、数据类型、输入值、编码 HEX、说明 | 由 Core 返回的实际字段映射生成 HEX，不由 React 重算。普通可输入值读取 `CommandValueStore`，未保存的输入按原文短暂缓冲并按身份匹配持久化；清空只作用于当前型号、协议和指令。 |
| 原命令 HEX 预览 | 字节位置、总长度、字段颜色、参数高亮和复制 | 22 字节宽屏一行显示；宽度不足才折行，不拆开单个 HEX 字节。复制仅含报文字节；分段长报文按顺序读取。输入、协议、固件或目标变化会使旧预览失效。 |
| `CommandParameterPresentation` 解析结果 | 参数、参数值（含查表含义）、备注三列；原始 HEX 可折叠并可复制 | 只用 Core 的 `businessRows` 与 `clipboardText`；只有唯一匹配可以复制解析结果，多候选继续显示候选状态。未引入新的字段拆列或伪造匹配结果。 |
| 内存修改符号表 | 六列：变量、地址、数据类型、长度、权限、状态 | 只选择型号库已登记的固件；符号按需分页查找。多选、双击加入和单元格复制工作在真实字段上。 |
| 内存修改操作表 | 七列：变量、地址、数据类型、长度、数据单元、修改值、状态 | 仅修改值可编辑；数据单元与报文字节由 Core 计算。按当前操作预览后可逐条生成，发送仍逐请求审核。 |
| 内存下卸操作表 | 五列：变量、地址、数据类型、符号长度、状态 | 下卸长度来自符号；不提供任意地址范围输入栏。多变量可由 Core 拆成有序物理报文，不自动发送。 |

内存工作区默认的单元格 Ctrl+C / 右键复制和协议表格输入选区复制保持原生文本；否则复制当前单元格。查找、预览、保存、生成不会偷偷改剪贴板。

## 定义、草稿与最近输入

| 数据层 | 含义与行为 |
| --- | --- |
| 协议库 JSON | 唯一权威协议定义文件；包含指令、字段规则、类别和用户 metadata。新建空库、保存、另存、导出均对整份库执行。正常预览不会重写它。 |
| 未保存定义草稿 | 基于加载/最近保存的快照，包含当前指令字段、属性、类别和格式修改。底部“放弃修改”恢复整库快照，不碰最近输入；“保存协议库”使用乐观版本检查并原子更新当前 JSON。关闭/换库时保留保存/放弃/取消确认。 |
| 最近输入 | Runtime 内复用 C++ `CommandValueStore`，不放到协议 JSON、浏览器 `localStorage` 或型号 Git 目录。每个型号/profile 的 Runtime 状态隔离，再按登记的 `resourceId`、指令 ID、字段名称和类型兼容信息读取。存储的是原始文本，故诸如 `1e` 等未完成数值可在退出前保留。 |
| 预览与审核 | 最近输入恢复不会恢复旧 HEX、发送草稿或授权。字段/目标/协议变化后须重新校验预览，并对具体不可变请求重新审核；UDP 写入不表示设备执行成功。 |

最近输入 API 示例（Host 按活动型号注入已验证的 `scope`；调用方不能自行提供另一个型号的来源权限）：

```json
{
  "method": "tc.command.values.update",
  "params": {
    "protocolResourceId": "vts1.<当前型号中已登记的源ID与相对路径>",
    "commandId": "TCKR20",
    "values": { "目标角": "1e" },
    "bindings": {
      "目标角": {
        "input_type": "uint16",
        "data_type": "uint16Inv",
        "input_mode": "parameter"
      }
    }
  }
}
```

`tc.command.values.get` 接收同一协议身份和指令 ID，返回匹配字段的原文 `values` 与 `bindings`；`tc.command.values.update` 会让 Runtime 对字段签名再次核对；`tc.command.values.clear` 删除此协议中这个指令的最近输入。运行时以当前已登记资源身份解析协议文件；字段名重复或 `input_type`、实际数据类型（含端序）不匹配时不恢复。定义草稿期间，仅和磁盘基线定义仍相符的输入可以暂存；定义保存后再按新定义提交。放弃定义修改时会重读相容的最近输入。

## 整库与单项导出

遥控顶部文件菜单的“导出协议库”不带 `commandIds`，因此仍导出整份协议库，不受当前指令或树多选影响。资源树单指令/分类右键导出带显式 `commandIds`；Native 在导出前把内存草稿 `commandChanges` 应用到候选整库，再按选择筛选，能导出尚未保存的字段、类别和 metadata 变更。JSON 会复制原协议库顶层额外 metadata，并只保留被选定义所需的类别祖先。XML/DOCX 继续走已有 Core 导出器。

```json
{
  "method": "tc.protocol.export",
  "params": {
    "protocolResourceId": "vts1.<当前型号已登记协议文件>",
    "expectedVersion": "<打开时的协议版本>",
    "commandIds": ["TCKR20"],
    "commandChanges": [
      { "commandId": "TCKR20", "definition": { "command_id": "TCKR20", "name": "当前草稿中的指令", "parameters": [] } }
    ],
    "sourceId": "<当前型号已登记输出目录>",
    "relativePath": "导出/TCKR20.json",
    "format": "json"
  }
}
```

每个 `commandId` 必须唯一并属于应用草稿后的候选整库；空列表、重复 ID 和外来 ID 会拒绝。目标是已登记来源中的新文件，不覆盖已存在目标。`expectedVersion` 仍用来拒绝导出时已外部变化的源。超过单帧限制的完整草稿使用 `tc.protocol.patch.begin/append`，最后由 `uploadId` 导出；分段缓存不写协议源文件。普通 `commandIds` 导出不会更新当前协议或版本。

## 公共事件 JSONL 导出

事件列表和事件数据库仍属 VTSuite 公共服务，遥控 UI 关闭也能由公共事件 UI/Host 查询与导出。JSONL 用户文件不是 `events.sqlite`，本轮没有迁移事件数据库。

导出窗口调用 `event.export.options` 获取当前型号有效的“试验数据”来源及上次选择；允许用系统目录选择器选取一个新的目录，并通过 `event.export.resolve` 将绝对路径解析为已登记来源身份。导出请求使用 `{modelId, category, fileName, destination:{sourceId,relativePath}}`。Runtime 再验证来源仍属当前型号，并以 `QSaveFile` 在已确认目录内原子写入 JSONL；同名不覆盖。未登记、已撤销、无效相对路径或不可写会明确报错，不回退到 C 盘、Downloads 或 Runtime `exports`。事件筛选和完整历史详情（包括实际 `commandHex`/通信 `hex`）分页导出，不受 UI 当前已经加载事件数量限制。

## Windows 实测记录

以下操作发生在已登录的隔离验收 Profile，使用同一型号和登记资料，不是日常 Profile 更新：

- Desktop 正常退出并重启后，生成页测试输入恢复 **13 个参数**；协议 JSON 文件内容 SHA256 在输入写入／读取前后不变。原始字符串 `-` 在不同指令之间仍按指令分别保存，没有被数字格式化。
- 宽窗口中 **22 字节** HEX 连续一行显示；复制结果仅含这些 22 个字节。真实表格复制变量名、地址和操作名称分别得到各自单元格文本；符号搜索、指令生成和保存不会改写剪贴板。
- 实际 XML 流程：从遥控顶部整库菜单导出包含 **3 个定义**的 XML；在型号库选择明确的目标空 JSON 协议库并完成合并，目标库看到三条定义，原先加载协议库内容保持不变。现已新增的资源树单项/分类 JSON/XML/DOCX 子集导出按 Native 专项测试核验，另见下表截图。
- 使用同一登记协议、固定 VTC 来源和 VTSuite 0.4.2 真实 Release 工作区对照：13 个参数均设为 1 时普通指令 HEX 为 `1601C000000F000D010101010101010101010101011A`；登记同一固件后按需解析到 **92 个符号**；内存写入 HEX 为 `1601C000000B160901200000000000001252`，地址下卸 HEX 为 `1601C00000091707200000000004AAEC`。修改与下卸报文由同一 TC Core 生成。只有 loopback/仿真发送测试，未连接真实设备。
- 可选参数缺省验收：协议内有 `required=false`、`definition_default=77`，生成请求不提供该参数时，Core 预览 HEX、生成产物读取 HEX 与 `send.prepare` 实际待审 HEX/hash 相同；随后必填字段空缺仍明确拒绝。来源协议 JSON 字节保持不变。
- 公共事件 Windows Runtime 专项 **3/3**：型号 A/B 各自导出到自己的已登记数据目录并按 `modelId` 隔离；本地数据目录改名后导出失败且不回退；在 fixture 数据目录临时拒绝当前用户写入后返回写入错误、无目标文件/备用目录，finally 中恢复 ACL 原 SDDL。目录改名是离线目录模拟，不是物理拔盘。

独立 Desktop Profile 缺少登录凭据时仍停在 DSH 官方欢迎页；未伪造登录、改凭据或绕过欢迎/认证流程。此轮遥控 UI 运行使用既有已登录隔离验收 Profile，日常 Profile 未升级。

上述手工操作覆盖真实参数恢复、协议输入与生成隔离、剪贴板、整库 XML/JSON、型号库显式目标合并、真实固件及普通／内存指令字节。自动化证据：Host/UI **100/100**，Native CTest **7/7**；事件导出成功/失败及型号隔离另有 Windows Runtime 专项测试 **3/3**；最终生成一致性用例验证 `CommandValueStore` 可选默认值不会污染生成 BIN 或发送预览。整体实现已按固定 VTC 控件与交互对应，但没有据此标记整套工作流已由用户逐控件验收。

原 VTC 有一条需要保留的行为差异：在测试中双击 BIN 会直接弹出 VTC 自身的发送确认；操作者取消后未发送。VTSuite 使用 Runtime 中绑定型号、请求、报文和目标的独立人工审核流程，这是本项目明确允许保留的发送安全边界，不复刻旧的直接发令入口。

## 分项验收状态

| 验收项 | 状态 | 当前证据和未完成范围 |
| --- | --- | --- |
| TC Core/API | **PASS（本轮实际 API 范围）** | 固定来源 VTC Release 对照、协议/XML解析、编码/校验、BIN解码、内存修改/下卸结果及分段导入已由 Native 专项覆盖。未实现测试序列、遥测判读或真实设备执行。 |
| 协议与 BIN 资源 | **PASS（登记/导入/工作集分开）** | 型号库集中登记协议、BIN和固件；协议合并明确 JSON 目标和冲突处理；BIN复制导入显示 Runtime 目标、冲突并需确认；打开既有引用仅加入工作集。实机 GUI 仍待用户操作确认。 |
| VTC 工作流与 UI 等效 | **实现与同场景对照已完成；1∶1 用户验收未完成** | 下方索引列出资源树、编辑、生成、解析、内存修改和下卸六个对照场景；右键、树、协议字段、生成输入/HEX、解析业务行、内存工作区和复制均有映射及自动化覆盖。不能由截图或测试替代用户逐控件验收。 |
| 型号与固件 | **PASS（本轮实际型号范围）** | 沿用既有 Catalog 和 resourceId；当前型号试验数据目录隔离；相同固件下解析出 92 个符号。生产型号数据和 OUT 文件未逐项验收。 |
| 发送审核 | **PASS（仅模拟/Loopback）** | 生成、BIN发送与 Agent 请求都经过 Runtime 审批；测试取消后无物理发送。已验证本机 loopback 传输；未连接真实设备，UDP写入不代表设备执行成功。 |
| Windows 离线 | **安装包交付 PASS；完全断网验收未完成** | 安装包包含离线 TGZ、Runtime 和运行所需 DLL/插件，隔离 Profile 安装已验证。没有执行断网冷启动、干净 Windows、凭据失效或无登录条件下进入工作区的测试；无凭据的新空 Desktop 会停在 DSH 官方欢迎页。 |

## 已知边界与待验收

- 当前窗口与 DPI 截图是在同一台 Windows 上取得：宽窗口 **1440×852**、窄窗口 **1280×821**。这覆盖窄窗布局，不代表不同 Windows DPI 都已验证。
- 固定 VTC 293 源码和 Release 构建在真实窗口运行并作同场景比对；图像只放原始截图，不用重绘或拼接 UI。**用户尚未逐控件确认；VTC UI／交互 1∶1 未标记验收通过。**
- 新空 Desktop、无登录凭据时停在 DSH 官方欢迎/登录页；没有伪造登录、修改凭据或绕过欢迎页。专业功能在单独的已登录隔离 Profile 中验证。该结果只证明官方入口的界限，不证明离线登录。
- 没有执行物理断网、全新干净 Windows、登录凭据失效、多 DPI 或真实设备测试。临时重命名数据目录和 ACL 拒写是受控文件系统故障模拟，不能写成拔盘或物理介质断连。
- 右侧 Agent 使用原生 DSH Conversation；无模型服务时无法实际调用模型。Agent 对话不替代 TC Core 预览和发送人工审核。

## 离线包安装与回退

最终产物位于仓库 `artifacts/`：

- `artifacts/VTSuite-0.4.2.zip`：含可安装的 `vtsuite-all-0.4.2.tgz`、安装/启动/卸载脚本和用户文档。
- `artifacts/vtsuite-all-0.4.2.tgz`：可直接交给 DSH 官方 `plugin add` 的单一 Bundle。

在隔离的新 Profile 中安装（从 ZIP 解压后运行；`$dsh` 指向本机 DSH CLI）：

```powershell
$dsh = '<DSH安装目录>\resources\runtime\cli\bin\dsh.cmd'
.\Install-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-exact-acceptance
.\Start-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-exact-acceptance
```

脚本针对专用 Profile，不接受 `desktop`、`web` 等日常 Profile 名称；本轮没有更新日常 Desktop。升级前留存旧版 TGZ 和该专用 Profile 的 `package.json`、`pnpm-lock.yaml`、`cordis.patch.yml`。回退时关闭 Profile，只移除并重新安装 Bundle：

```powershell
& $dsh plugin --profile vtsuite-exact-acceptance remove '@vtsuite/all'
& $dsh plugin --profile vtsuite-exact-acceptance add --offline '<升级前留存的 vtsuite-all-版本号.tgz>'
& $dsh --profile vtsuite-exact-acceptance
```

catalog、型号文件、DSH 会话和 Runtime 历史属于各自的数据目录；升级或回退不需要删除或重建 Profile。若所选旧 Bundle 不在 pnpm 本地存储，先确认它是离线包随附或原 Profile 缓存的完整 TGZ 再执行回退。脚本说明见 ZIP 内 [installation.md](installation.md)。

## 同场景截图索引

截图不做裁剪、伪造窗口或叠加控件；原 VTC 固定源码截图与实际 VTSuite DSH 窗口并列展示，分辨率/DPI在每组标题标明。

| 场景（两侧截图均为同一 Windows 1440×852 当前 DPI） | 固定 VTC Release（293db5c） | VTSuite 0.4.2 隔离 Profile |
| --- | --- | --- |
| 资源树、分类/BIN层级和右键菜单 | [VTC](screenshots/exact/vtc-resources.png) | [VTSuite](screenshots/exact/vtsuite-resources.png) |
| 协议编辑、包头和字段规则 | [VTC](screenshots/exact/vtc-editor.png) | [VTSuite](screenshots/exact/vtsuite-editor.png) |
| 五列指令生成与HEX | [VTC](screenshots/exact/vtc-generation.png) | [VTSuite](screenshots/exact/vtsuite-generation.png) |
| 三列指令解析 | [VTC](screenshots/exact/vtc-decode.jpg) | [VTSuite](screenshots/exact/vtsuite-decode.png) |
| 内存修改 | [VTC](screenshots/exact/vtc-memory-write.jpg) | [VTSuite](screenshots/exact/vtsuite-memory-write.png) |
| 内存下卸 | [VTC](screenshots/exact/vtc-memory-dump.jpg) | [VTSuite](screenshots/exact/vtsuite-memory-dump.png) |

宽屏表格另外在 **1280×821** 的窄窗口视口检查折行、侧栏挤压和工作区滚动；该截图对应当前测试窗口 DPI：[VTSuite 窄窗口](screenshots/exact/vtsuite-workbench-1280x821.png)。仅凭同机两种窗口大小不能推断其他 Windows DPI。

## 长协议及公共事件的补充实测

Windows 实际操作含 1500 字段的隔离协议：Ctrl+F 定位 `字段1500`，修改最后一行备注，点击保存协议库，重新打开同一协议并再次定位，备注恢复正确，文件仍有 1500 字段；原有字段 metadata `customMarker:1499` 仍在。普通 22 字节对照协议在生成输入恢复、预览与放弃草稿前后内容不变。

另在同一已登录隔离 Profile 暂时停用遥控 UI，导航没有“遥控”入口时，从型号库导出公共事件，实际在型号数据目录得到 15 行 JSONL；完成后恢复原插件配置。见 [无遥控 UI 的事件导出](screenshots/exact/events-without-tc-ui.png)、[长表末行重新加载](screenshots/exact/vtsuite-long-field.png)、[型号库显式目标协议合并](screenshots/exact/model-protocol-import.png)。

## 最终解压包验证与保留结果

2026-10-30，最终 ZIP 解压后，用专用 Profile 和此前不存在的 pnpm store 执行安装：`--offline --ignore-scripts`，实际 `downloaded 0`、`@vtsuite/all 0.4.2`。对该安装目录的 `runtime/vtsuite-runtime.exe` 运行 IPC 集成测试，PATH 仅 Windows 系统目录，不使用开发 Qt 路径：6/6 通过、0 跳过，覆盖握手、版本、正常停止、重复实例、Profile 隔离、异常退出、依赖消费者与传输边界。该证据证明已安装 DSH 环境下的离线依赖闭合与本地 Runtime；不等于整机断网或干净 Windows 验收。

最终源码 `pnpm typecheck` 通过；`pnpm test` 100/100、0 跳过；Release CTest 7/7。编译器为 GCC 13.1（MinGW 13.1.0），Qt 6.11.1，CMake 3.30.5。日常 Desktop 的 cordis.patch.yml、cordis.yml、package.json、pnpm-lock.yaml、pnpm-workspace.yaml 与原 catalog 逐字节一致；原 42 个会话文件仍存在、大小未变。本轮没有升级日常 Profile，也没有把会话或 catalog 打入交付包。
