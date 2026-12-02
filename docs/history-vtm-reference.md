# VTM Oracle 历史查询到 VTSuite DSH 插件映射

## 参考基线

- VTM Oracle UI 与查询基线是 `D:/Data/502/VTSoftware/vtm-oracle`，提交 `6cc6977e0668421e7b1c3407f3c2bf89734b80b9`。
- 该源码树对应 VTM 1.10.0 系列。单独的便携验收记录还列出 `2f6c3d552ce5e0bb237405a76a06482964e3dbb3`，采用哪份便携包时应继续用随包 `verification.json` 确认版本。
- VTSuite 目标是独立的 Windows DSH 插件与现有 Native Runtime。该功能只读访问 Oracle 中已有的 VTM 共享录制或 TDM 试验。插件不接管 VTM 的实时记录写入。
- DSH 侧文件位置是 worktree 中的 `packages/vtsuite-history`、`native/vtsuite-runtime/history`、`packages/vtsuite-all`。界面、Host 和 Native 仍在集成中。此清单用于逐项对照，不表示现场 Oracle 已连通或完成 GUI 验收。

## VTM 到 DSH 工作流映射

| VTM 操作 | VTM 代码证据 | DSH 对应入口与文件 | 当前结论 |
| --- | --- | --- | --- |
| 打开历史查询工作区 | `src/app/MainWindow.cpp` 构造 `historyWorkspace_`，加入「数据查询」tab；`src/ui/HistoryWorkspace.cpp` 实现工作区与结果标签 | 独立 `@vtsuite/history`，由 `packages/vtsuite-all/cordis.patch.yml` 装入 DSH；`packages/vtsuite-history/src/index.ts` 注册 Host、remote 和 Agent tools | 有独立插件和 Host/Native 初始实现。最终 Web/Desktop 工作区导航、重复打开只复用一个工作区仍待 GUI 验收 |
| Oracle 数据源设置 | `MainWindow.cpp::configureHistoryDirectory`；`history/oracle/OracleConnection.cpp` | `packages/vtsuite-history/src/service.ts` 保存 DSN、账号、时区和临时密码状态；Native `history/oracle/OracleConnection.cpp` 负责 QODBC 连接 | DSH 设置数据模型已开始接入。ODBC 管理、驱动检查、GUI 测试连接结果窗口是否完整覆盖 VTM 要逐项核对 |
| 驱动、连接及读取权限诊断 | `MainWindow.cpp::configureHistoryDirectory` 启动独立 `--oracle-diagnose`，显示驱动、登录、原生录制和 TDM 读取步骤 | history remote 的 `settings.diagnose` 到 Native `hist.diagnose`；进程内使用的代码位于 `native/vtsuite-runtime/history/oracle/OracleConnection.cpp` | 本机无实际数据库。真实 DSN/登录/TDM 权限验收明确待外部数据库环境，不可报通过 |
| 选择 VTM 共享录制或 TDM 试验 | `HistoryWorkspace::chooseOracleRecording` 加载 `History::sessions` 或 `TdmHistory::tasks`，支持刷新、双击和当前协议目录 | history service 操作 `sources.list`，Native `hist.sources` | 接口与读取适配器存在。切换类型时防止旧目录响应覆盖新选择及无协议工位实际选取待 GUI 验收 |
| 读取归档参数目录 | `chooseOracleRecording` 调用原生 `History::variables` 或 TDM variables，再用 `HistoryCatalogPresentation::definitions` 转成协议目录 | 操作 `variables.list`，Native `hist.variables`，界面应保持源身份和参数顺序 | Native/Host 路径在集成。多包跨选、重复 ID、同名异义和 101 项限制需执行 |
| 时间范围与 TDM 归档时区 | VTM 起止默认为近 10 分钟；选择来源后带入归档边界，TDM 块时间额外放宽 1 秒 | 工作区以纳秒十进制字符串传递范围，`settings.timeZone` 用于 TDM 档案时区 | 需要按给定脚本核对秒内边界、跨日和时区。数据库不可用时用合成输入验证状态计算，并标记真实查询待验 |
| 选择查询变量 | `TelemetrySearchPicker`、`HistoryVariableDelegate`、`rebuildVariableTree`：按分组显示参数名称和较小字号/灰色 ID，允许多选、删除与清空 | 复用遥测定义目录和 `VTSuiteWorkbench` 数据接口，history client 维护查询草稿 | VTM 样式证据已记录。跨包身份、顺序、软删除源变量、上限和 UI 字体待最终静态/GUI 对照 |
| 遥测与资源树的字体及相邻条目区分 | VTM 变量 Delegate 使用组名 DemiBold、变量名常规字重、ID 小一号并弱化；控件以分组层级组织 | 型号资源 UI 在 `packages/vtsuite-library-ui/src/client.tsx`，颜色和字体在 `packages/vtsuite-library-ui/src/styles.css`；本轮增加分组标题、资源标题、路径和类型的字号/字重层级，以及相邻条目的浅灰交替底色 | 代码已接入。需用最终包在浅色、暗色和嵌套目录检查对比度、hover/选中与原有按钮可用性 |
| 从实时遥测行加入查询 | `MainWindow.cpp` 表格上下文菜单「加入历史查询」以及 `historyWorkspace_->collectVariablesForQuery` | 遥测插件通过 `controller.historySelection` 把选中参数交给共享 `VTSuiteWorkbench.history`；`packages/vtsuite-library-ui/src/workbench.ts` 提供跨插件接口 | Host 接口存在。连续跨包追加的待确认窗口、取消不落地和确认后打开工作区仍需逐项运行验证 |
| 从监视事件创建草稿 | VTM 主窗体事件入口调用 `HistoryWorkspace::prepareEventQuery`；监视模板可追加变量 | `packages/vtsuite-monitoring/src/client.tsx` 通过 `VTSuiteWorkbench.history.fromEvent` 发出查询草稿 | 入口需核验事件有精确时间和参数时的实际结果。用户确认执行前不能自动跑查询 |
| 执行数据查询与结果标签 | `HistoryWorkspace::query`、`createQueryResultPage`、`WorkspacePageHost` | `packages/vtsuite-history/src/service.ts` 的 `query.open/page/close`，Native 历史读内核；工作区结果页保留 query handle | Native/Host 基本路径已开始接入。独立结果、多标签切换、取消、分页、旧句柄和保存的提交边界需完整 GUI 测试 |
| 表值模式、分页和复制 | `HistoryWideTable.cpp`、查询结果页工具条，原始采样/每秒末次及源码/工程值模式 | history client 表格与 Native `hist.page` | 100/250/500/1000 行分页、列宽、表头/值复制、原始采样与每秒末次跨接口一致性待核验 |
| 原始报文详情 | `HistoryViewportDataDialog.cpp`，按会话和物理包序号读取原始帧 | `query.packet` → Native `hist.packet` | 要用样本身份验证同毫秒多包、缺值和源隔离。无 Oracle 样本的 UI 占位不能算报文读取通过 |
| 历史绘图 | `HistoryWorkspace::query(true)`、`TelemetryPlotWindow.cpp`、`PlotSpecVisualEditor.cpp`、`HistoryPlotDataReader.cpp` | `packages/vtsuite-history/src/history-plot.tsx` 按 query handle 读取已返回绘图窗口 | 有独立绘图模块。时间、阶梯、XY/XYZ、工具提示、缩放、平移、断点、模板和窄窗更多菜单仍待对应数据与 GUI 验收 |
| 视窗数据和变化定位 | `HistoryViewportDataDialog`、`HistoryChangeLocatorBar` | 应使用当前 result handle 及样本身份读取视窗和变化前后样本 | 映射需求已记录。只有 Native/Host 操作成功返回确切样本后才能关闭，不从普通显示曲线推断通过 |
| 导出和报告 | `HistoryExportDialog.cpp`、`ReportWorkspace.cpp`、`ReportGeneration.cpp` | history 工作区结果导出/报告操作复用结果 handle 和 Native 后端写文件 | 模板、XLSX/CSV、整查询而非当前页及报告生成需分别测。还没有测试的格式留待完成 |
| 回放 | VTM `HistoryReplayPage.cpp` 和 MainWindow 的历史回放连接 | Oracle History Codex 明确排在本次后续；此轮 VTSuite 历史查询插件范围不包含回放 | 设计上保留在后续 |

## 验收状态写法

- **静态已对照**：固定提交代码路径已找到，且 DSH 目标接口或组件已定位。
- **Host/Native 已测**：由对应自动化或 Native 单测实际执行，写清数据样本和测试环境。
- **最终包 GUI 已测**：从解包后安装的 DSH 窗口实际执行；截图和操作日志存于验收目录。
- **真实 Oracle 待测**：仅在没有可连接 Oracle 的环境下使用。驱动未列出、登录未试或数据权限未知时，各自记录实际原因。
- **不纳入本期**：历史回放。其他行不可仅因为目录名、API 声明或页面入口存在就标成已验收。

固定参考：VTM `6cc6977e0668421e7b1c3407f3c2bf89734b80b9`；Oracle portable 资料如被使用，继续核对随包 verification 文件。本机无法连接实际 Oracle，因此真实 VTM 录制往返、旧 TDM 过程权限和多工位数据库性能均待数据库环境提供后验收。
