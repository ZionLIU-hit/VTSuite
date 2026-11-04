# 状态监视迁移与验收

## 固定参考与交付范围

- VTSuite 起点：`2a92feb9a287ac12ebbd4dfba0ed4ba4f8f7e18f`。
- 开发分支：`codex/feature/vtsuite-state-monitor`，独立 worktree；未合并 main。
- VTM/VTC 对照：Vibe-Testing `3eb8d7281d5fea5df7a33faaf64b8d26c4e56004` 的 Git 对象。未把原工作目录中的未提交文件作为参考，也未修改原仓库。
- 新插件：`@vtsuite/monitoring`。仍是 DSH 中的 VTSuite 工作台，原生进程只依赖 Qt Core/Network/Sql，不启动独立 VTM/VTC，不加载 QtWidgets。
- 版本保持 `0.6.0`。本开发包命名 `VTSuite-0.6.0-state-monitor.zip`，避免与先前遥测包混淆。

本次以原 VTM 的功能和交互为迁移依据；原判读状态机、精确原码比较、计算、模板解析和归档算法直接编译进 Runtime。网页控件不能据此自动视为原 Qt 窗口的逐像素等价物。本文将实现范围和实际验收分开记录，不宣称所有 VTM GUI 分支已经人工逐项验收。

## 实现对应

| VTM 参考 | VTSuite 实现 | 保留行为 |
|---|---|---|
| `MonitoringProfile/Codec/Store` | `native/vtsuite-runtime/tm/monitoring` | `vtm.monitoring-profile` 1.0、规则分组、启用状态、协议绑定、正式校验和独立存储 |
| `MonitoringRuntime`、`VerdictEngine`、`TelemetryCalculation` | 同名原生模块 | 单次判读、区间内达标、持续监视、仅记录变化；延迟、进入窗口、开始/结束条件、连续满足、异常/恢复确认、数据有效期 |
| `MonitoringSessionManager` | 每型号 MonitoringService 持有的会话管理器 | 多准则同时运行；暂停、继续、停止和全部停止；网页切换不停止判读 |
| `MonitoringRuleComposerDialog` | 遥测右键“加入状态监视…” | 选择新建或已有准则、规则分组；去重所选遥测；每项生成目标待设置的单次判读/全程规则 |
| `MonitoringProfileEditor` | `packages/vtsuite-monitoring/src/editor.tsx` | 分组/规则树、复制、删除、移动、排序、合并、批量模式/区间、未保存处理；基本信息、判读区间/时间约束、判读内容 |
| 原编辑器排版 | 同上及 `styles.css` | 规则树 170 px；判读区间 430 px、时间约束 310 px，间距 11 px；可用宽度小于 751 px 时上下排列；滚动保留底部操作栏；适配 DSH 主题 |
| 条件及判据弹窗 | 同上 | 独立开始/结束条件、AND/OR、多条判据、单项编辑、容差、高级设置；下层草稿不因上层取消而丢失 |
| `TelemetrySelectionSession` | Workbench 的 `telemetrySelection` 会话 | 临时返回实际遥测页面，跨分包/临时页加入已选；单项/绝对值 1 项，作差 2 项；确认返回或取消；协议版本/型号改变终止旧选择 |
| 单项/计算判据 | 原计算引擎及网页判据编辑器 | 单个遥测、求和、作差、模长、绝对值、最大、最小、多变量一致性；采样时差；计数增量及回绕；变化事件及最小变化/间隔 |
| 原码/容差/枚举 | 正式 Codec 和 `normalizeCriterion` | 0x 原码保留字符串与 64 位精度；范围两端使用相同值域；容差转换为原 `approximately_*` 操作；枚举标签映射正式值；非法数字不转换成 0 |
| `MonitoringTemplateStore` | 原模板存储及模板界面 | 分类管理、导入/导出、独立编辑、创建准则、插入模板、来源模板更新；新实例生成独立规则身份 |
| `MonitoringWorkspaceEventFeed` | 原事件 Feed，经 QtCore 解耦 | 最近 100 条、重要/告警/活动/历史待确认/运行事件、清空显示边界、确认/恢复投影；重启不复活已清空的显示 |
| 历史监视记录 | `monitor.sessions/events/exportEvents` | 按运行分页查看、导出整次运行 JSONL；确认持久化；与实时遥测原始记录分开 |
| 公共事件 | `RpcServer::appendEvent` → `EventStore` | 监视事件以 `tm.verdict.*` 进入共享事件记录；保留发生/确认时间、会话、规则及证据；TC 事件继续使用同一存储 |

“终止测试”保留原准则动作值。在独立监视会话中不会凭此启动或操作其他程序；真正终止测试仍需要测试执行会话的消费者。VTSuite 本分支没有迁入 VTP 测试执行插件。

## 两项修复

### 公共事件清理

增加“清空显示”，按型号持久化已清理的事件序号边界。后续订阅和“加载更早记录”均遵守这个边界，其他型号不受影响。刷新或重新进入页面不会重新显示旧记录，新事件继续出现。历史 JSONL 导出保留完整事件，清理不会抹掉发令或监视审计资料。

监视工作区自身的“清空显示”使用原 VTM 的归档流边界，与公共事件显示独立；均不删除归档，不确认或恢复活动告警。

### 遥测栏目宽度

表格按实际列宽总和使用固定布局，避免浏览器再次分配宽度。拖动过程只更新本地宽度，松开后提交显示偏好；取消/失焦清理监听并恢复已保存宽度。拖动手柄的点击、双击不再冒泡为表头排序。双栏相同字段共享宽度。

实际浏览器验收把“名称”从 160 px 拖至 220 px，DOM 读回两个名称列均为 220 px，表头没有排序标记，行序保持不变。

## 验证记录

本节记录本任务内已运行的检查，历史文档中的测试数不作为本次结果。

| 检查 | 已取得结果 | 证据边界 |
|---|---|---|
| TypeScript | `pnpm typecheck` 通过 | Host、网页和测试的静态类型 |
| Native Release 全套 | 最终干净 Release 18/18 通过 | 包括既有 TM/TC、事件导出、监视集成及原 VTM 事件归档目标 |
| 监视/事件专项 | 5/5 targets 通过 | `monitoring_service`、原 VTM modes/counter、session manager、event archive，以及 public event export |
| 既有 Node 全套 | 214 通过、0 失败、1 跳过 | 跳过项是未配置独立固定解码 oracle 的可选测试；不将其算通过 |
| 新增监视 Host/UI 数据契约 | 4/4 通过 | 两准则并行，真实 IPC 公共事件、清理及导出、模板独立身份、运行中禁止改写、型号草稿隔离、容差/原码/非法目标 |
| 实际安装 | 专用 Profile 离线安装，0 下载 | 使用已安装的 DSH 0.2.1-rc.3；未替换日常 Profile |
| 实际网页交互 | 右键加入 → 编辑 → 浏览遥测选取 → 返回，目标值 10 保留 → 保存 | 使用合成协议，不涉及用户生产资料 |
| 实际 UDP 回环界面 | 低值 5 触发告警；公共事件清空后高值 20 恢复正常，新恢复事件显示 | UDP 仅 `127.0.0.1`；不是设备试验 |
| 视觉检查 | 修正深色主题文字/背景、规则卡片布局 | 已看实际界面；未遍历全部窗口尺寸、DPI、主题和多显示器组合 |

最终提交之后的 ZIP 解压和最终包 smoke 结果由交付说明及 `.local` 验收日志记录，避免把开发目录测试称为最终包验证。

## 遥测、遥控是否全部迁移

结论：**不能称为全量迁移。** 这不是由状态监视插件存在与否决定的，原源码和现有 VTSuite 仍有以下实际边界。

| 组件 | 已迁入的主要能力 | 实际缺口/差异 |
|---|---|---|
| 遥测 | 规范协议及协议集、XML/LZP/Word/Excel 导入导出、解码/公式/枚举、UDP、实时表、临时页、实时图、原始和 typed SQLite 记录、Agent 接口 | 分包跨来源移动和文件夹归组已补齐，见 packet-organization.md；历史查询、回放、报表和历史绘图专属操作仍缺独立数据查询插件 |
| 遥测资源管理 | 统一型号 Catalog，已加载协议树和工程资源操作 | 原独立遥测库登记、独立报文解码 GUI 被既有 VTSuite 设计替代/取消，不能算原 UI 1:1 |
| 遥控 | 编解码、分类/指令/字段、BIN、协议库、参数与内存操作、ELF/DWARF、大端 SPARC、UDP 封装、审核/发令、事件与 25 个既有工具 | 旧序列资源 CRUD、序列引用重写、旧发送调用及 VTP 兼容层未迁移；测试计划/序列编排不在现有 TC 插件中 |
| 状态监视的跨插件入口 | 遥测页面加入和浏览选取、公共事件已接通 | 原“在数据查询中使用”与“从事件转到历史数据查询”等动作依赖尚不存在的数据查询插件；VTP 嵌入式会话不是本次独立监视服务的替代目标 |

对照当前 VTC 固定参考中的 31 个同路径 C++ 文件，17 个文本相同、14 个存在适配或差异；差异包含明确的序列/发送入口移除和 VTSuite 自己的资源、草稿、授权、BIN 工作集适配。文件相同数只说明源码复用程度，不证明完整功能或 UI 等效。

## 使用与交付

1. 解压 `artifacts/VTSuite-0.6.0-state-monitor.zip`。
2. 使用包内 `Install-VTSuite.ps1`，指定已安装 DSH 0.2.1-rc.3 的 `resources/runtime/cli/bin/dsh.cmd`，并选择独立 Profile，例如 `vtsuite-state-monitor-dev`。
3. 使用同 Profile 执行 `Start-VTSuite.ps1`。
4. 选择型号，加载遥测协议集。在遥测行右键选择“加入状态监视…”，设置准则后保存并启动。
5. 在准则的判据编辑窗口点“浏览选取…”，到遥测页面选择并确认返回。切换网页不会停止后台监视；停止使用时明确停止准则和接收接口。

`runtime/vtsuite-runtime.exe` 是随插件交付的原生服务，不是独立桌面工作台。目标机需要已有 DSH；不需要 Qt SDK、编译器、Node 开发依赖、系统 Python 或旧 VTM/VTC。包内含 Qt/MinGW/SQLite 及 Word/Excel 私有 Python 运行时。没有将测试 EXE、参考源码、录制数据、测试 Profile 或缓存打入包。

本任务没有真实设备、全新 Windows 系统或整机物理断网的验收证据。全量 Qt 窗口与全部交互路径的严格 1:1 验收仍不能仅由上述专项测试推定。

## 界面证据

[准则编辑器](screenshots/state-monitor/editor-dark.png)和[判据及容差](screenshots/state-monitor/criterion-dark.png)为本任务合成型号的实际 DSH 网页截图。已有正式准则修改容差后保存，磁盘回读为 `op=approximately_equal`、`relative_tolerance=0.02`。截图不代替全部弹窗及 DPI 组合验收。

配置弹窗与遥测联动的后续逐项补齐见 [状态监视配置交互对照](monitoring-editor-parity.md)。
