# Runtime 与遥控迁移记录

## 当前发送管理

**指令工作集**按型号持久保存已加载的 BIN 引用。型号库管理全部登记资源。发送页的目录、数量、筛选和列表只包含已加载的文件。用「加载文件」或「加载目录」按需添加。移除或清空工作集保留磁盘原件、型号登记和待发项。

工作集按目录组织。可在「指令属性」里设置一个可选标签（旧版的「分类」），直接输入关键词即可和编号、名称一起搜索。标签不影响接口、封装或文件路径。协议中的分类仍用于协议树分组。

单击只选中一行。用编号旁的拖动手柄加入待发区或调整顺序。两侧的「反解指令」按需打开同一个独立窗口，可查看原始 HEX 和协议解析结果。未打开协议时可在窗口中选择已登记的遥控协议。只有唯一匹配且重新编码校验一致的结果才能载入编辑器。

**待发区**保留发送按钮，成功写入后可再次手动点击。行内按钮只发送本行，与勾选无关。底部按钮在无勾选时发送高亮行，有勾选时按队列顺序发送勾选项。勾选后「移除选中」只删除这些待发项，「清空」仍清空整个待发区。转入测试细则也沿用勾选范围。工作集行内按钮或双击仍只发送该行。

每次主动发送创建新请求。批量操作先核对全部所选项，每条发送前仍核对内容及接口。失败或回执不明时停止后续发送，已完成项从这次勾选中移除。全部成功时保留勾选，方便重复操作。回执丢失只查询原请求，状态未明时请先核对发令记录。Agent 和测试细则保留各自的授权流程。

**发令记录**按请求合并显示最新状态。时间精确到毫秒，并列出编号、指令名、接口、码字 HEX 和结果。未登记名称时显示文件名，缺少编号时优先显示来源指令 ID，均缺失则显示「—」。码字显示指令原始内容，超过 32 字节以省略号标识。点击记录查看完整码字和业务参数。发令记录与事件记录独立清空显示，JSONL 保留各阶段原始事件和线路报文。「本机已写入」表示本机完成 UDP 写入，设备执行结果仍需结合遥测判断。

### 指令与发送

单条指令保存 BIN 时，选择保存目录并确认文件名即可。分类沿用协议中的分类，不影响实际保存路径。选择主控 EB90 后，优先使用指令自带的功能号、接口号和部件号。普通指令沿用所选封装的默认值，修改默认值后可在报文预览中核对新的帧头。只有勾选“指定本条主控封装参数”才会单独保存本条设置。直发不使用这三个号码。

新型号初始没有接口和封装。进入「遥控 → 文件 → 接口与封装」，导入配置或手动创建。指令库、待发区和测试细则共用同一组接口与封装。指令来源、文件名及旧分类不决定可选接口。未配置或原接口失效时请在遥控指令库修改分配。测试细则编制界面仅显示发送接口和封装，不能用其他地址代发。

| 内容 | 处理方式 |
| --- | --- |
| 源包 | 根据实际内容选择直发、前缀、ZLQ、DMS 或主控封装。主控封装需指定终端及相应参数。 |
| 完整报文 | 保留原字节，避免重复封装。动力学场景是业务协议模板，仍支持组合生成和分帧。 |
| 内容语义不明 | 先核对 BIN 内容和用途，再指定内容语义及发送设置。 |

在遥控发送管理中点「VTC 指令库」，选择正在使用的 VTC 版本下的 config/command_catalog.json。确认导入前可查协议数、参数数和 BIN 数。普通协议使用独立副本编辑。主控导出目录应包含同级 commands/bin-settings.json 及其引用的 BIN，逐文件校验 SHA-256 后按原分类保存在型号指令目录。原协议、索引和源包保留，不按内容去重。批次标识来自协议及索引，重复导入同一批次会复核已保存的文件。

新建协议可选空白协议、TW2 标准模板、ZLQ 标准模板、动力学场景模板。空白协议仅编码显式字段和指定填充。标准模板在同一编辑器管理帧头、业务参数和校验。动力学场景使用 38 个参数，单场景 276 字节，保留按槽位组合生成。原 sunwise_control 数据按原布局兼容，导入索引与原 BIN 保持不变。

保存单条 BIN 或编辑指令时可指定主控功能号、接口号、部件号。发送所用主控接口决定终端、目的地址和分帧。指令的三项参数优先于接口默认值。新建主控接口默认按 994 字节分帧，旧接口在未明确设置分帧时沿用原规则。主控封装与 ZLQ 标准模板可独立选择。

可通过「VTC 指令库」按分类或多关键词筛选协议并查看参数、初值及单位。清空工作集后可选批次点「加载到工作集」，无需重复从 VTC 导入。

### 导入单个 BIN

在「遥控 → 文件 → 导入 → 导入 BIN…」先选文件。选「复制到指定文件夹并登记」后，点「浏览…」打开系统文件夹选择器，也可输入完整目录路径。可以选已登记库中的子目录或库外的普通目录。库外只登记这个副本，同名文件不会被覆盖。「原地登记」直接引用源文件。批量导入的 500 条限制只针对批量来源。

单独导入普通 BIN 时保留已有编号。无编号时按当前型号名称加三位起始的流水号分配。例如型号 test 使用 test-001、test-002，保留大小写，跳过已占用编号。型号名称中的空白替换为下划线，前缀最长 40 个字符。重新登记同一文件保留编号，普通目录刷新不批量改号。

带有 `bin-settings.json` 的主控目录需要保持索引与文件一致。使用「导入指令库」保留指令绑定。单独复制一个 BIN 不会带走索引中的参数。

### 接口与封装分开管理

「主控封装（不补前后缀）」保持数据区原样，仍会添加 EB90 帧头和校验。帧头里的功能号、接口号、部件号依次使用本条指定值、指令库索引值或封装默认值。发送接口决定目标地址和端口，和帧头中的接口号是两个不同的设置。只有接收端要求逐字节直发时才选「直发（无封装）」。已包含完整通信帧的文件选「完整通信报文（不再封装）」。

在「遥控 → 文件 → 接口与封装」中，接口只维护名称、目标 IP、端口和启用状态，新增接口可以单独保存。封装管理帧头、校验、原码前后缀、功能号、协议内的接口号、部件号和分帧。需要限制适用范围时，在封装页取消勾选「全部可用接口」并选择适用的接口。未勾选任何地址的限定封装暂不可用。保存 BIN、编辑指令、分组分配或操作待发区时，先选发送接口，再从与该接口和当前指令内容相容的封装中选择。一个地址可供多种封装使用。同一封装被多条指令引用时，修改它会影响所有对应的后续预览。

旧版配置中的「前置站 VX」和「前置站 VX 2」等显式命名的条目，在设置中保留原名称和绑定编号。使用时，旧配置将同一 IP、端口、模式及启用状态拆成普通和主控两条记录，且没有单独限定适用接口时，选择器可合并展示目的地。原有指令仍引用原组合标识。可在「接口与封装 → 导入配置…」中选择原主控 TestNodeConfig.xml，预览 VXWORK、VXWORKB、VXWORKBB、VXWORKC 的 UDP 终端。名称和地址取自文件，其他节点不导入。已有接口不被覆盖。新增项先加入草稿，涉及真实地址时核对目标后再确认保存。

旧型号按原配置读取，升级前备份型号目录。核对后可选择「保存为新版配置」。迁移按终端、地址、端口、模式及启用状态归并，保留原组合标识。新版 communications.json 使用 schemaVersion 3，存放 endpoints、envelopes 和稳定的组合引用 pairs。旧版程序无法直接读取新版配置，降级前请备份原型号配置。旧指令及细则中明确保存的接口标识继续解析。配置发生变化后须重新复核受影响的细则。保存时按型号版本检查并原子替换。真实目标仍需在界面复核。

新型号使用「导入配置…」，勾选接口和封装，加入草稿后保存。仓库 examples/telecommand/closed-loop-interfaces-v3.json 是回环仿真配置。主控四个接口对应四个终端。主控历史使用方式包括下列七个组合。

| 指令来源 | 发送接口 | 封装 |
| --- | --- | --- |
| 带主控索引的原库 | 按指令分别选前置站 VX、综1模拟器、系统管理单元或高通模拟器 | 主控封装（不补前后缀） |
| 闭环文件注入原码 | 系统管理单元 | 闭环文件注入（补 00 11 04） |
| B 令裸码 | 系统管理单元 | B 令裸码（补 00 11 01） |
| 防尘装置 b 电机原码 | 系统管理单元 | 防尘装置 b 电机（补 00 03 01） |

三个补前缀的预设采用 5459 / 32 / 0、单帧。自定义前后缀各最多 256 字节，先拼接一次，再按需每 994 字节分帧，逐帧计算长度和校验。旧 ZLQ 闭环文件注入使用固定前缀和上述固定号码。自定义主控源包按指令或封装设置处理。DMS 独立封装。

报文设置控制源包布局。带主控参数的普通指令可以选择主控源包、自定义协议、TW2 或 ZLQ。改变布局会改变数据区字节，请在预览中核对。固定偏移源包和专用场景模板保留原结构。

在指令库里「编辑指令」可保存单条的接口与封装，表格上的临时选择不写回默认值。勾选多条或右键已加载文件夹后批量设置，可单独保留任一项。预览检查数量、跳过原因和实际报文，确认后应用。修改已有固定设置时需勾选覆盖。保留项无法解析或与新选择不兼容时跳过。普通 BIN 不按文件头推断用途，禁止给带主控索引的原码再加总线前缀。

### B 令与主控序列

在「遥控 → 发送管理 → VTC 指令库」选择「导入 B 令 XLSX」，打开主控的发送指令集.xlsx。旧 VTC 索引合并过同内容的指令别名，完整编号请以原表为准。工作集中的 B 令按原序号排序，旧版分段目录在磁盘上保持原状。

- 编号取自第七列“备注”，例如 BZ3027、SZ51223、MZ0042 或 PZ012。只在备注开头或结尾有一个明确编号时采用。没有明确备注编号时，优先识别主控原名称开头的 BZ 编号，再回退至第一列序号。旧主控目录也按原名称识别，例如 BZ2001转太阳定向 分为编号 BZ2001 和名称 转太阳定向。相同编号的不同记录按序号区分。
- 增加指令时填写未用过的序号，保留前导零。改名只改名称。删除整行时保留其他行的序号。
- 可从选中的版本导出 B 令 XLSX。改好后重新导入完整表，确认后替换当前工作集中的 B 令引用，保留旧版本和其他指令。
- 在「测试细则 → 导入细则」选择主控 .ts 序列文件。只解析主控 XML，按原顺序转换为草稿，定时执行相对于测试开始，间隔执行相对于前一步。导入不会启动执行。
- 仅以当前工作集匹配来源。唯一匹配保留只读引用，多候选保留待核对编号。禁用步保留为说明，其他未转换动作需手动配置。只读或缺少绑定的指令不能直接通过预检。

### 动力学场景

1. 在遥控工作台打开「动力学场景」，选择神州动力学或模拟源。分别使用完整动力学初始化底表和 GNSS 模拟源配置表，两套场景独立保存。
2. 在分组内编辑参数或导入本组。选择全部分组可合并多个工作簿。场景按型号和底表版本保存，导出 Excel 保留参数值，不保留公式和原表样式。
3. 预览列出与底表不同的参数。生成使用完整参数集。可生成 BIN、加入待发区或转入测试细则，以上操作均不发包。
4. 动力学帧和模拟源帧分别使用各自的封装，按完整报文引用。细则按顺序引用各帧，动力学后续帧设置 5 ms 延时，实际间隔受执行器调度周期影响。

在待发区按行选择与该指令目标类型匹配的接口。所选接口被修改或移除后需重新选择，不能自动改发到默认端口。

### 自动长度与指令内部校验和

生成页的自动字段由当前预览填入长度或十六进制校验值。编辑校验和字段时，选择起始和结束字段、算法、是否按位取反，再选择保留低 8 位或全部 16 位。输出 16 位时另选输出字节序。

| 算法 | 计算方式 |
| --- | --- |
| 字节累加 | 逐字节相加，保留 16 位累加结果 |
| 16 位字累加（大端） | 按报文顺序跨字段两字节一组，高字节在前。范围长度须为偶数 |
| CK1 / CK2 双累加 | 使用 CK1、CK2 两个校验字节组成结果 |

例如累加结果为 0xABCD。直接保留低 8 位得到 0xCD。勾选按位取反后先得到 0x5432，再取低 8 位得到 0x32。这些选项仅针对指令内部字段，外层封装按通信接口设置处理。

### 发送管理和待发区的反解

选中指令可查看解析结果。参数注入和遥测替换使用与 BIN 内容哈希关联的生成快照或匹配的参数总表确定业务字段。缺失必要定义、候选冲突、版本变化或校验失败时不自动确认。重新编辑需验证原始字节和重新编码结果，加载为副本后可另存或重新加入待发区。原 BIN 和待发项均保留。内存类指令按编码字段恢复，多记录 VTCBIN01 可逐条查看。

---

以下 M0 至 M7 是迁移时的基线和历史验收记录，操作说明以本页上方为准。

## M0：基线与依赖审计

VTSuite 基线为 `47f23d5a936f95f95df7e650bbc6ba0d085191e7`，本地 main 与远端 main 一致。新分支为 `codex/feature/vtsuite-runtime-telecommand`，开发前不存在同名分支与 worktree。VTSuite 主工作区干净。本轮仅推送功能分支，不合并 main。

VTC 来源为 `ZionLIU-hit/Vibe-Testing` 提交 `293db5c50d8fbe98d73911e1f56af7cb407313e4` 的 `Software/VTController_1.1`。只通过 Git 对象读取该版本，不使用来源工作区的未提交文件，不修改来源仓库。来源工作区有 345 条未提交状态，必须原样保留。

迁移前的源码依赖清单：

| 源文件组 | 直接依赖与处置 |
| --- | --- |
| CommandCore、CommandValueStore | Qt Core/Network、BinaryResourceContext、BinSettingsStore。保留字段模型、Catalog、编码和字段范围；移除旧 CommandService 的发送/审批、AuditHistory 和序列资源方法。新发送入口必须经过统一 SendGate。 |
| CommandDecoder | CommandCore；保留精确重编码匹配、字段/枚举/位域反解。 |
| ProtocolService、ProtocolImport | CommandCore、三个 io 导入/导出器；移除旧序列目录及改名后重写序列引用逻辑。协议算法保留。 |
| CommandSetService、BinSettingsStore、BinWorksetStore | CommandCore、BinaryResourceContext；列表路径需要另做轻量 metadata 查询，不能调用旧 listManagedBinWorkset 的逐文件 payload/SHA 路径。 |
| ArtifactService | CommandCore、受控 BIN 目录；复用生成文件和读取验证规则，不让调用者指定任意覆盖路径。 |
| MemorySymbols、DwarfParser、ArrayDimension | Qt Core/Sql、CommandCore、libdwarf；按需解析。不能引入 Memory UI。 |
| FirmwareService | MemorySymbols、Qt Sql；旧实现的复制式 firmware repository 不直接作为型号资源登记库。新固件选择引用综合库资源，衍生 SymbolDB 放 Runtime 状态目录。 |
| io/LegacyProtocolXmlImporter、BlockTemplateXmlImporter、ProtocolDocxExporter | Qt Core、CommandCore、ZLIB；保留格式适配，无 Widgets。 |
| 明确排除 | app/MainWindow、Widgets、AgentServer、ExternalApiService、MCP、GateClient、SequenceRunner、SequenceResourceService、VTP/TestPlan/Step 兼容入口。 |

确认了旧 CommandService 的 send 与 sendBinaryResource 中存在 `Q_UNUSED(approved)`，以及 requestId 仅进程内去重。因此不迁移其物理发送入口；新服务必须将持久化请求状态、授权绑定和实际 UDP 写入合并到单一检查边界。

当前 Native 工具链实测：Qt 6.11.1、MinGW GCC 13.1.0、CMake 3.30.5，Ninja 已找到。Qt 安装含 Core、Network、Sql、SQLite 插件与 ZlibPrivate；libdwarf 使用来源中提供的 2.3.3 源码及许可。目标机只需要最终 Bundle 中的运行依赖，不需要这些开发工具。

M0 不声称 TC Core、Runtime IPC、DSH 或离线包已经通过。后续阶段分别补充真实命令、数量及证据。

## 分层与状态约定

Runtime 为 QCoreApplication 原生私有进程，使用当前用户受限命名管道和 JSON-RPC 2.0。Host 负责固定 Bundle 路径启动、依赖消费者计数、超时与取消；认证凭据只通过匿名 stdin 引导，不进入命令行或日志。TC Core 不依赖 UI。

综合库仍是型号、来源和 Session 关联的权威服务。Host 每次按真实 Agent 身份确定型号，并把已验证的来源快照交给 Runtime；Runtime 只在该调用范围内解析资源，不能通过 Agent 自报的绝对路径扩大访问。

Event Store 为 Profile 本地 SQLite，seq 单调递增，按型号查询。runId/stepId 仅为关联字段。发送成功仅表示本机 UDP 写入成功，设备执行结果未知。重启后不自动重发任何请求。

## 阶段结果

| 阶段 | 状态 | 证据 |
| --- | --- | --- |
| M0 基线与源码能力审计 | 完成 | 本文依赖清单，Git 完整 SHA，实际工具链输出 |
| M1 Runtime/IPC | 原生进程与 IPC 专项通过，DSH 冷启动留待 M7 | Release 编译通过；`pnpm exec tsx --test tests/runtime-ipc.test.ts`：4 通过，0 失败；typecheck 通过 |
| M2 TC Core | 算法迁移及对照专项通过，业务 API 接入继续进行 | 400 条真实 TW2 指令定义/预览/反解与来源提交一致；反解测试 8 通过；XML 导入测试 10 通过；内存/符号 11 通过、2 跳过 |
| M3 API/权限/发令 | Native API 专项通过，Host/Agent 适配留待 M5 | `pnpm exec tsx --test tests/runtime-ipc.test.ts tests/telecommand-native.test.ts`：14 通过、0 失败；CTest 4/4 通过；typecheck 通过 |
| M4 公共事件 | Native/Host API 专项通过，事件面板视觉验收留待 M6/M7 | Native/Host 专项 18 通过、0 失败；真实崩溃恢复、JSONL 导出、增量游标、型号隔离与活动读取取消通过；typecheck 通过 |
| M5 Agent Tools | Host/正式工具定义专项通过，真实 DSH LLM 会话留待 M7 | 新增 20 个工具并保留 11 个；全套 Node 测试 43 通过、0 失败；CTest 5/5 通过；typecheck 通过；TW2 对照仍 400/400 一致 |
| M6 遥控 UI | 实际 Web/Native 工作台专项通过；Electron/离线验收在 M7 | 44 个 Node 测试通过；真实 loopback 发令、500 字段保存、50 次切换、两种主题与真实 Agent 工具调用 |
| M7 Bundle/DSH/离线 | 部分完成，干净 Windows 验收待补 | 本机离线安装、正式 appExit、安全退出及能力组合通过；详见 runtime-acceptance.md |

M1 关键文件：`native/vtsuite-runtime/src/{main,RpcServer,EventStore}.cpp`、`packages/vtsuite-runtime-host/src/{index,manager}.ts`、`scripts/Build-Native.ps1`。实际测试从收集后的运行目录启动原生 EXE，PATH 只保留 Windows 系统目录，验证 Qt Core/Network/Sql 和 SQLite 驱动闭包。EXE 导入表没有 QtGui/QtWidgets。SQLite 初始化及正常退出 checkpoint 已执行；事件写入、发令去重与补读由 M3/M4 继续验证。

M1 不包含 TC 算法、DSH Bundle 注册或真实 UI 验收。能力消费者的 TC 依赖场景将在实际 TC 模块接入后测试，不以不存在的能力或 Mock 作为通过。

M2 已编译 `vtsuite_tc_core` 静态库，包含本文审计后的 core/memory/io 实现。没有复制整个 VTC 工程。编码/反解/导入测试继承来源提交；Memory 测试将原机器绝对路径改为环境输入，使用 14KB 合成 ARM ELF 夹具验证实际 libdwarf 与 SQLite SymbolDB。两项需要额外真实固件的可选用例没有输入，明确跳过，不能作为实机固件通过。

真实 TW2 对照命令：`node scripts/compare-vtc-core.mjs <reference-oracle.exe> <tc-oracle.exe> <TW2.xml>`。参考程序仅由来源提交的未修改算法编译，为新建无窗口测试程序，不是启动 VTC.exe。400 个完整指令对象、400 个成功预览及其反解对象深比较一致；83 条导入警告也一致，不能把警告中的未支持条目称为已支持。正文、协议与完整业务输出只保存在忽略的证据目录，不提交用户协议。

M3 关键文件为 `src/ResourceScope.*`、`TcService.*`、`TcCommands.cpp`、`TcBins.cpp`、`TcMemory.cpp`、`TcSend.cpp`。业务 API 已实际接入原生 Runtime 的 tc 能力。模拟无 UI 消费者和第二消费者共用同一进程，释放一个不会停止另一个。明确禁用 TC 时返回 CAPABILITY_DISABLED。

已验证：协议 JSON/XML、核心预览/生成/反解、受控产物读回、协议外部变更与乐观版本检查；1500 字段局部保存不会丢弃未加载字段；长报文遵守原核心长度上限，拒绝而非截断。`definition_default` 仅表示用户显式保存的协议默认值，旧 input_value 实例值仍不写回定义。按地址操作没有伪造固件身份，复用原有物理指令拆分器。真实 ARM ELF 选择、符号搜索、变量修改及 200000 字节下卸生成 4 条物理指令通过，生成路径不发送。

BIN 列表/刷新只访问元数据。真实 Windows ACL 禁止 payload 读取后，列表仍成功，verify 明确失败；该测试的 ACL 在 finally 中恢复。VTCBIN01 由原 CommandSetService 解析，先返回复制目标计划，受控 UI 确认后导入独立物理文件，原文件保持不变；容器本身不能直接作为一条 UDP 数据报发送。

发送审批由 Runtime 私有操作密钥验证 HMAC，绑定型号、requestId、最终 wire payloadHash、目标、接口快照、具体动作、有效期和 nonce。密钥仅经匿名 stdin 传入，不通过命令行或 Agent 参数。Agent 的 approved=true 无效。实际 loopback 接收端确认：授权前 0 条，受控确认后 1 条；重复请求和 Runtime 重启后仍只收到 1 条。文件、元数据、协议、接口或参数改变时旧授权失效；过期、取消及超限请求不发出。仿真接口只允许 loopback。

CTest 的发送失败用例通过 Native 传输依赖注入返回失败，验证真实 SQLite 状态与事件，不将其标为 Windows OS 实际网络失败；Runtime 和 loopback 测试本身始终是实际原生进程。持久化 LOCAL_SENDING 崩溃窗口的 Native 测试验证重开后转为 STATE_UNCERTAIN，绝不重发。所有 UDP 成功结果均为 LOCAL_UDP_WRITTEN、deviceResult=UNKNOWN。

M4 增加公共 `packages/vtsuite-events`（类型、正式 Host Remote、可复用 React 事件面板），以及读原 Catalog/Project 的 `LibraryScopeResolver`。Host 身份单元测试使用 Catalog 中的会话关联，不依赖 UI 当前选中项；真实 Agent/DSH 会话验收仍在 M5/M7。事件面板暂只完成源码及类型检查，不冒充 GUI PASS。

原生业务由串行工作线程拥有，SQLite 连接也在该线程创建和关闭；IPC 主线程持续接收取消消息。协作检查点覆盖读取循环、保存提交前及物理发送前。256MB 活动读取取消后没有提交 verify 结果。取消不能撤回已经提交的文件操作或 UDP；发送请求可通过持久化状态查询，禁止超时后自动重试。

事件 API 已支持 query/describe/subscribe/export、latest/before 历史分页、增量 after 游标及类型/状态/时间/类别过滤。export 实际生成私有状态目录中的 JSONL 文件。Native 自身追加 runtime.log 和干净退出标记，不自动删除日志；实际异常终止后恢复时追加 runtime.recovered，未完成物理发送窗口转 STATE_UNCERTAIN。

Runtime 通过真实能力工厂按消费者要求加载 TC；仅事件消费者不加载 TC，后续 TC 消费者在原进程激活它，重启恢复已登记消费者要求。Host 使用官方 pluginPackages 的 Profile 与 Bundle 解析结果。每个 Profile 新建自己的 Runtime UUID 标记，数据位于本地应用数据的 UUID 目录；复制 Profile 到新路径会生成不同标记，避免误连。该标记不是型号或会话数据库。Native EXE 仅从 @vtsuite/all 的固定 runtime 目录解析，不接受 API 提供可执行路径。

来源仓库复核中已清除一次失败归档命令留下的单个 0 字节文件，状态条目数回到初始 345；未更改来源源码、工程资料或用户的原有状态。

M5 关键文件：`packages/vtsuite-telecommand/src/{index,service,tools}.ts`。提供共享 Host Adapter、20 个正式工具定义与受控操作通道；生成的 BIN 通过原 CatalogService 登记，不让 UI/Agent 直接访问 catalog.json。Native 接口、产物、协议和固件 ID 显式传递，工具不依赖 UI 选择。详见 telecommand-agent-tools.md。

Node 工具专项使用合成执行身份和真实 Catalog/Runtime，不冒充 LLM 会话；两项工具集成用例覆盖全部 20 个工具。未授权 confirm、伪造 scope/operatorProof、跨型号以及未绑定会话被拒绝，实际仿真接收端保持 0 条。原有 23 项综合库测试也全部通过。Native 增加无 UI 依赖的协作取消检查，DWARF 中断会释放调试句柄并能重新解析；协议/ELF 解析算法结果保持来源一致。固件先解析进临时对象，校验完成后一次采用，失败/取消不会把旧选择的 ID 与新符号混在一起。

中文插件名的官方机制已审查：客户端扫描器只接受完整包名或路径，不接受子路径包入口；元数据读取器跳过相对路径。后续 Bundle 将通过内嵌正式子包和导出的 locale/en.json、locale/zh.json 提供中文标题。临时打包实验已验证 bundledDependencies 的离线加载，采用仅暂存目录的 hoisted 布局，不改变源码 workspace 或用户全局 pnpm 配置；完整 Bundle 验收仍在 M7。

## M6 实际工作台验收（2026-10-28）

新增 `vtsuite-telecommand-ui`，通过现有 SharedSidebar 唯一声明的 `vtsuite.explorer` 扩展面板增加遥控入口，原生 sidebar.workspaces 和 Conversation 保持原实现。协议/BIN 各自保存搜索、选择、分类折叠和滚动；按型号保存参数、定义草稿、Agent/事件栏状态。文档关闭有保存/放弃/取消提示，页面切换保留草稿；浏览器关闭检查所有型号的未保存内容。

实际隔离 DSH 0.2.1-rc.3 Web Profile + Windows Native Runtime 验收：

- 页面新建型号及四个默认目录；新建 JSON 协议，参数 42 生成 `16 01 C0 00 00 03 00 01 2A 2B`，保存 BIN 后综合库可见。
- 页面审核具体 loopback 请求，接收端仅收到 1 个与预览一致的 10 字节数据报；公共事件记录请求、授权及 LOCAL_UDP_WRITTEN，设备状态明确 UNKNOWN。
- BIN 工作集信息、内容验证与反解实际显示参数值 42。
- 500 字段协议搜索第 500 字段，局部编辑并保存后实际文件仍保留 500 字段；第一字段保留，末字段修改正确。
- 1280×720 下长表内部滚动容器高度约 301px，表本体约 9466px，文档总高度仍 720px，保存栏位于窗口内。1920×1080 原生 Agent 输入框靠底部显示。
- 型号/DSH/遥控连续 50 次切换：侧栏 DOM 数量一直 1，宽度一直 279px；协议搜索与编辑状态保留。
- 浅色和深色使用 DSH 主题变量；保留原生工作区、会话和工具调用展示。
- 真实 DeepSeek 会话实际调用 runtime_status/protocol_list，返回同一型号 ID、Runtime 0.4.0 和两份真实协议资源。与 M5 合成身份专项区分记录。
- 插件管理实际展示中文 Bundle 名称与六个中文组件身份和职责。

首次 GUI 发现打包后的函数形参被改名导致 Typert SRC 回退匹配失败，已改为官方 TypertRegistry 的 Host invocation 注册，Client 严格 descriptor 不变；修复后真实 Remote 调用通过。新增 Native 模板/指令 CRUD、全字段搜索和数组变量修改专项通过。全套 Node 测试：44 通过、0 失败、0 跳过。

证据位于本地忽略目录 `.local/evidence/M6-*`。这些是 Windows 上实际 Host/Native 与浏览器前端截图，尚不等同于原生 Electron 窗口截图或干净 Windows 离线安装。M7 单独记录边界。

## M7 安装与生命周期检查点

已完成全新 Release 构建、47 个 Node 测试、5 个 CTest 目标、最终 Runtime 的 TW2 对照和本机离线 TGZ 安装。依赖表为 Qt Core/Network/Sql + MinGW/系统 DLL，没有 QtGui/QtWidgets；ZlibPrivate 与 libdwarf 静态链接，包中附运行许可和版本信息。SDK 由 DSH 提供，打包子插件不引入额外 SDK 下载。

实际 DSH 安装组合验证仅综合库、不加载 TC UI 的共享消费者、显式禁用 TC 和官方 appExit 正常退出。任务执行器强杀进程树与正常 DSH appExit 分别记录；前者不能伪称正常关闭，后者已保存 cleanShutdown=true。Windows Native 进程独立进程组仍保留父进程监视与正式 IPC shutdown，相关专项通过。

M7 原生窗口验收随后已补齐：正式目录选择器、正常退出、最终 TGZ 离线更新和重启、型号/会话恢复、编码与 BIN 生成、取消请求及原生 Agent 读取 UI 产物均已通过，并保留真实 Electron 截图。当前仍没有干净 Windows 测试环境。保留本地阶段，不报告总任务完成，不推送/合并 main。完整对照、PASS/FAIL 与证据路径见 runtime-acceptance.md。

原生验收补充：最终候选 TGZ 在独立 Electron 离线更新后，正常菜单退出保存、型号/四目录/Workspace/Session 恢复通过；原生 Agent 实际调用 runtime_status/bin_list 读取 UI 新生成产物。已保存浅色、深色、DSH/遥控同主题、取消请求和 Agent 截图。实际 Runtime 模块来源只在 Bundle 与 Windows 系统目录中，未加载 Qt SDK。原生窗口检查为 1282×821 与最大化 2670×1152；1920×1080 是另行固定视口的前端检查。M7 现仅缺独立干净 Windows 环境，不能把本机模块闭包测试当成干净 OS。

收口补充：事件列表的实际报文 HEX 改为按需详情读取，完整字节仍在 SQLite 和导出文件中。6×65000 字节真实 loopback 回归通过，来源路径改变且内容相同的缓存保存/授权回归通过；接口配置参数缺失明确拒绝。全套 Node 测试更新为 47/47，Native send_gate 再次通过。
