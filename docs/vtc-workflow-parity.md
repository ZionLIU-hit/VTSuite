# VTSuite 0.4.1 遥控工作流修复

基线为 VTSuite `85fa5f156544eb08ab755f7722ab6537f492bac5`，功能分支 `codex/fix/vtsuite-vtc-ui-workflow-parity`。VTC 对照固定为 `293db5c50d8fbe98d73911e1f56af7cb407313e4`；没有修改原 VTC/VTP/VTM，也不合并 main。

## 对象与操作边界

一份 JSON 是一个协议库，可包含零条或多条指令。顶部“遥控 ▾”管理整库文件；协议树管理当前库的分类和指令；BIN 树管理文件工作集；型号库管理来源引用。资源分页和中央“指令编辑／指令生成／指令解析”分别保存状态，发送来源由具体操作明确指定。

协议新增、复制、删除、移动分类和字段编辑先改整库草稿，保存时通过 Native API 原子写回。删除最后一条可以保存空库；另存绑定新文件；JSON/XML/DOCX 导出针对整库。外部文件变更和目标覆盖均检查实际版本。大变更通过有界分段上传，最终一次保存，取消上传不写入部分库。

协议导入先登记原文件引用，读取并展示冲突计划，再合并至当前库草稿；不会移动、复制或覆盖来源。重读和撤销记录仅保留在当前 Desktop 会话，重启后不可用。BIN 的打开不复制，导入需要展示目标位置并确认复制；工作集移除不删除文件。

## 原 VTC 操作对照

| 原 VTC 能力／操作 | VTSuite 0.4.1 入口与行为 |
| --- | --- |
| 协议库文件新建／打开／保存／另存 | 顶部遥控菜单；空 JSON 合法，多指令统一保存 |
| XML/JSON 导入、重读、撤销 | 顶部导入流程；冲突逐项跳过／复制到当前库草稿 |
| XML/JSON/DOCX 整库导出 | 顶部导出；DOCX 模板来自同一固定 VTC 提交并编译入 Runtime |
| 指令分类／新建／复制／删除 | 协议树分位置右键；Ctrl/Shift 多选后批量移动／删除 |
| 参数八列表及专业字段配置 | 指令编辑；详情折叠、内部滚动、搜索、字段复制／移动、列宽与分区记忆 |
| 普通生成与五列参数表 | 指令生成；类型控件、核心范围校验、真实 fieldMap 对应 HEX |
| 内存修改 | 选择 memory_write 指令自动进入；型号固件搜索、多选变量或地址操作、修改值、核心拆包 |
| 内存下卸 | 选择 memory_dump 指令自动进入；多变量／地址范围，核心合并及有序物理指令集合 |
| 固件树与符号 | 固件在型号库逻辑分组登记；仅内存页按需选用，Runtime 维护唯一当前固件和缓存 |
| BIN 文件／目录及语义 | BIN 树按需打开；元数据刷新不读取全部载荷，设置指令内容／完整报文／未确认 |
| BIN 反解与复制 | 指令解析；精确候选状态、参数／对查含义／备注、折叠原始 HEX 和复制 |
| UDP 发送 | 保留目标与封装算法；UI/Agent 共用 Runtime 的不可变请求、人工审核、最终物理发送门禁 |
| VTC 直接循环发送 | 不迁移；内存物理产物由用户逐条选择审核，已写入 UDP 不可撤回 |
| 运行记录 | VTSuite 公共 SQLite Event Store；业务事件与系统诊断分开，历史保存当时实际字节 |
| VTP/序列／TM 判读 | 本轮不实现，不创建假服务或伪造设备执行结果 |

## 安装、升级与回退

ZIP 内含 `vtsuite-all-0.4.1.tgz`、安装／启动／卸载脚本及用户文档。目标机需要已安装 DSH Desktop 0.2.1-rc.3，不需要开发 worktree、旧 VTC、Qt SDK、CMake、编译器或 Python。Runtime 是 Bundle 内部组件，由 Host 管理，不直接双击运行。

```powershell
$dsh = '<DSH安装目录>\resources\runtime\cli\bin\dsh.cmd'
.\Install-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-parity-acceptance
.\Start-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-parity-acceptance
```

如果已有该测试 Profile 使用独立 pnpm store，升级时增加 `-StoreDirectory '<原store根目录>'`，保持其存储位置，不修改全局 pnpm 配置。首次在空 store 的安装使用本地 TGZ，`--offline --ignore-scripts`，SDK 由 DSH 自身提供。安装脚本拒绝直接写入日常 desktop 等内置 Profile。

升级前正常退出目标 Profile，保留原 TGZ，并备份 package.json、pnpm-lock.yaml、pnpm-workspace.yaml、cordis.patch.yml、catalog 和 DSH 运行状态。只替换 `@vtsuite/all`，不要重建 Profile 或修改其它插件。回退时正常退出，再以相同官方 plugin remove/add 命令安装原 TGZ，恢复对应 Bundle 设置；不删除 catalog、资料或会话。0.4.1 的 schemaVersion=1 读取仍兼容既有型号和来源。新增的 revokedSessionIds/revokedWorkspaceIds 为访问限制记录；回退到不支持撤销限制的旧版会失去这项修复，不能把旧会话视为安全重绑。

卸载用 `Uninstall-VTSuite.ps1 -DshCommand $dsh -Profile <测试Profile>`；原始文件、catalog、会话和 Runtime 历史保留。不要通过删除整个 DSH_HOME 或 Profile 来卸载。

## 验收证据

Native 运行、真实 DSH GUI、离线包安装和整机断网属于不同证据范围，分别记录，不能相互替代。

| 验证层级 | 本轮实际结果 |
| --- | --- |
| TypeScript / Host / Client 构建 | pnpm typecheck、pnpm test、pnpm pack:bundle；77 项自动化测试通过，无 skip |
| Native Release | Qt 6.11.1、MinGW GCC 13.1.0、CMake 3.30.5、libdwarf 2.3.3；CTest 5/5 |
| 原 VTC 算法对照 | 固定提交的独立 reference oracle 与本分支：400 份完整定义、400 份编码预览／字节／校验／字段范围／反解对象及 83 条警告一致 |
| 整库 Native API | 空库、新增三条同库、删除最后一条、原子保存／另存／JSON/XML/DOCX 导出、外部版本冲突、分类与额外元数据保留通过 |
| 大协议与有界 IPC | Native 分段上传 8×1500 字段（整体超过 1 MiB），commit 前磁盘不变；取消不产生部分保存；单页/单帧有界 |
| 真实 UI 文件流 | 从界面创建空库，再加入普通／内存修改／内存下卸三条定义；保存前磁盘 0 条，保存后同一 JSON 3 条 |
| 真实 UI 长协议 | 第 1500 字段搜索与编辑、前两字段排序、整库另存、1500 字段 DOCX 导出；磁盘字段数 1500，尾部值 42、原 metadata 和空分类仍在；DOCX 含全部 1500 个字段 |
| 页签与侧栏 | 型号→DSH→遥控 50 轮、150 次导航；一个 SharedSidebar，宽度始终 279.5 CSS px；内存值 17 保留；资源切到 BIN 时中央仍为生成页 |
| 真实 ELF / 内存 | 隔离型号登记并解析 ARM ELF，92 个符号；按变量生成 18 字节内存修改报文；按地址和多变量拆包另有 Native 集成回归 |
| 真实 UI 逐条发审 | 仅一条 Core 产物，经显式 radio 选择、审核和确认，专用 loopback 接收端收到一次 18 字节，HEX 为 1601C000000B160901200000000000001252；审核前 0 包 |
| 公共事件 | 同一持久 Event Store，游标补读、重启、型号隔离、大报文字节快照通过；业务列表不展示协议加载，UDP 成功始终标为设备结果未知 |
| 不启用 TC | 真实 DSH Host 组合禁用 TC Host/UI/Events，综合库登记、文件名搜索 1 命中及正文读取通过；Runtime 保持 STOPPED、0 consumers、无 Native PID |
| 安装包闭包 | 从 ZIP 解压 TGZ 安装；新空 pnpm store，--offline --ignore-scripts、0 下载；安装目录内 Runtime 使用最小系统 PATH，真实 IPC 6/6 |

通过真实 GUI 暴露并修正的额外问题包括：顶部子菜单同时展开导致点击错动作、菜单盖住对话框、新建文件丢草稿、1500 字段保存后过滤视图丢失、窄窗口表格正文被页脚遮挡、固定字段编辑未影响编码、Native artifact ID 与 Catalog resourceId 混淆、事件误展示内存模板占位值。字段校验和编码仍在 Core 完成，界面没有第二套编码器。

## Windows 离线边界

本轮使用现有 Windows 和已安装 DSH Desktop 0.2.1-rc.3 验证，不是全新 Windows 虚拟机。独立 Profile 没有配置 AI 模型，也没有输入或复制 API Key；关闭 DSH 官方“开始使用”引导后，可以创建型号、登记、搜索、读取正文、解析固件、生成/解析 BIN、访问事件和 loopback 发审。Agent 输入仍显示“请选择模型”，专业功能不依赖模型可用。

没有执行整机断网、防火墙阻断或伪造登录状态，也没有修改 DSH 登录机制。此前用户选择暂不授予管理员断网操作，此边界保留。因此“空 store 的离线安装和最小 PATH 的 Native 运行”通过，不能据此宣称“整机断网且登录已失效的 Desktop 冷启动”已通过。独立干净 Windows、账号凭据失效和无凭据欢迎页的完全断网路线仍待环境验收；这不代表当前 Windows 不支持运行。

无 TC Host 专项用 SIGINT 退出测试 Web Host，CLI 退出码为 1，未观测到 Cordis disposer；该专项没有启动 Native，不能充当 Runtime 正常退出证据。Desktop 正常退出应单独按应用菜单和 run-state.json 检查。

## 保留与限制

- 本轮开发在独立 worktree，原 VTC/VTP/VTM 仓库未写入。
- 型号与来源仍使用原 schemaVersion=1 Catalog；删除登记只移除引用，原文件/Git/旧会话保留。撤销 Session/Workspace 的新增记录阻止旧会话回落到全局范围。
- 只清理完全匹配的联试 description 文案；正常型号说明不隐藏或替换。
- 协议导入的撤销/重读记录仅在当前客户端会话保留；重启后文件与已保存定义保留，但不恢复上次导入的临时撤销记录。
- 本轮实测使用测试 ELF 和 TW2 对照协议，没有对用户生产 OUT/BIN 全量运行，也没有真实设备发送。
- Web Host 更新前应先关闭客户端，再更新并重新打开；本轮在保留旧 Web 页时重启 Host，曾观察到 DSH HMR 的 released session/scope adapter 错误；完整新客户端连接恢复。未修改 DSH 核心。
- 不实现序列执行、VTP 兼容层、TM 判读、测试插件或 Gitea。

## 实际截图索引

以下 Windows 截图均来自安装 TGZ 后的 DSH Desktop，使用隔离的验收型号、协议和 ELF，不含用户生产资料。修复后最大化窗口实际为 1440×852；1920×1080 与 1280×720 是同一 DSH 客户端的浏览器视口验证，不能混称为原生窗口分辨率。Windows 上的悬浮笑脸属于用户已有桌面程序，未修改截图。

| 同场景 | 修复前 | 修复后 |
| --- | --- | --- |
| 顶部整库菜单 | [原工作区](screenshots/workflow/before-workbench.png) | [遥控文件菜单](screenshots/workflow/after-native-top-menu.png) |
| 协议指令右键 | [原协议区](screenshots/workflow/before-protocol-context.png) | [仅指令操作](screenshots/workflow/after-native-protocol-context.png) |
| BIN 右键 | [原 BIN 区](screenshots/workflow/before-bin-context.png) | [仅 BIN 操作](screenshots/workflow/after-native-bin-context.png) |
| 协议编辑 | [原编辑器](screenshots/workflow/before-editor.png) | [八列表格](screenshots/workflow/after-native-editor.png) |
| 内存修改 | [原弹窗](screenshots/workflow/before-memory-write.png) | [真实符号、18 字节 Core 预览](screenshots/workflow/after-native-memory-write.png) |
| 内存下卸 | [原弹窗](screenshots/workflow/before-memory-dump.png) | [200000 字节拆为 4 条物理指令](screenshots/workflow/after-native-memory-dump.png) |

[Windows 原生 DSH 页面](screenshots/workflow/after-native-dsh.png)保留之前的工具查询历史；历史正文中的 0.4.0 是旧查询结果，不能作为当前运行版本证明。当前版本由安装包 Native handshake 测试确认。

主题和视口证据：[浅色 1920](screenshots/workflow/editor-light-1920.jpg)、[同主题 DSH](screenshots/workflow/dsh-light-1920.jpg)、[浅色 1280](screenshots/workflow/editor-light-1280.jpg)、[深色 1280](screenshots/workflow/editor-dark-1280.jpg)。真实表格 Ctrl+C 已分别核对变量名称、地址、编辑值；生成后 Core 数据单元和预览仍保留。最后一次长协议保存保持搜索过滤，尾字段值改为 43；先前另存副本中的 42 保持不变。

Desktop 通过应用菜单正常退出后，Runtime 的 run-state.json 为 cleanShutdown=true；重启没有重发，上述 loopback 接收记录仍只有一包。Web Host 的强制 SIGINT 结果仍按前文单独报告。

## 本轮验收判断

| 项目 | 结果与边界 |
| --- | --- |
| TC Core/API | PASS：Native Release、真实 IPC、固定 VTC 400 指令对照、整库操作、分段保存、目录导入与显式 unknown 语义重启后门禁 |
| 协议与 BIN 资源管理 | PASS：整库与单指令菜单分开，空库、保存／另存／导入／导出、轻量工作集；导入撤销为当前客户端临时状态 |
| VTC 工作流与 UI 等效 | PASS（本报告覆盖范围）：普通生成、八列编辑、内存修改／下卸、BIN 解析、真实 Core HEX；序列与遥测编排不在本轮 |
| 型号范围与固件 | PASS：沿用 Catalog 和原生 Session/Workspace，撤销后拒绝旧上下文；按需真实 ELF 92 符号；生产 OUT 未全量验收 |
| 发送审核 | PASS：不可变请求和最终 Runtime 门禁、持久去重；真实 UI 审核后仅 loopback 一包，设备结果明确未知 |
| Windows 离线运行 | 部分 PASS：本地 TGZ 空 store 离线安装、包内 Native 最小 PATH、无模型本地功能通过；整机断网冷启动、失效凭据及全新 Windows 未验收 |

日常 Profile 更新前，五份配置／锁文件和 catalog 与任务开始备份逐字节一致；现有登记为 2 个型号、15 个来源。已通过 DSH 官方 plugin remove/add 将日常 Desktop 的 VTSuite 单独升级至 0.4.1，使用稳定的外部 TGZ 路径，0 下载；其余 9 个插件依赖声明、cordis.yml、cordis.patch.yml 和 pnpm-workspace.yaml 保持不变。所有型号／来源 ID 保留。打开型号工作台后仅清理了那条完全匹配的联试 description 及其 updatedAt，未变更来源路径、Workspace/Session 关联或原始资料。日常 Desktop 正常显示旧会话与更新后的型号工作台；不提交 Profile、catalog、会话、临时数据库或私人绝对路径配置。

最终日常安装目录内的 Native EXE 在最小系统 PATH 下另跑真实 IPC 6/6，通过握手、版本 0.4.1、健康检查、Profile 隔离、异常退出反馈、取消和正常停止。该测试不使用日常型号数据，测试状态使用独立临时目录。

日常 Profile 原有的 `@deepseek-ai/dsh-mcp-client@0.2.0-rc.2` 被 DSH 0.2.1-rc.3 提示版本不兼容：仍安装但该插件启动受版本门禁限制。本轮没有修改它，也没有授予 exact-version exemption。VTSuite 与日常工作台已正常启动，此警告不应被误报为 VTSuite 安装失败。

复验命令：`pnpm typecheck`、`pnpm test`、`ctest --test-dir .local/native-release --output-on-failure`、`pnpm pack:bundle`；最终安装目录 IPC 专项通过 `VTSUITE_TEST_RUNTIME=<已安装Bundle>/runtime/vtsuite-runtime.exe` 与 `node --import tsx --test tests/runtime-ipc.test.ts` 执行。原始日志只在本机 `.local/evidence` 保存；截图和上述汇总随源码／ZIP 交付，不上传带认证参数的启动日志。
