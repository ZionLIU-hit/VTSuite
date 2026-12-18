# SQLite 历史实现来源

VT-Testing 的固定基准为 `codex/vtm/1.10.0-integrated-fixes` 的 `2f6c3d552ce5e0bb237405a76a06482964e3dbb3`，源目录为 `Software/VTMonitor_pure_1.1`。

| 功能 | VTM 源码入口 | VTSuite 对应模块 |
|---|---|---|
| 原始记录、紧凑观测与摘要 | src/history/HistoryStore、src/history/simple/ObservationRecorder、CompactObservationData、RowObservationStore | native/vtsuite-runtime/tm/history、TmService |
| 查询、绘图精确样本、回放 | src/history/simple/QueryFacade、PlotReaderFacade、ReplayFacade、SimpleHistory | Native HistoryService 与 @vtsuite/history |
| 条件区、表格、选取浮窗 | src/ui/HistoryWorkspace、HistoryWideTable、HistoryPendingSelectionDialog | packages/vtsuite-history、vtsuiteWorkbench.history |
| 遥测与监视事件联动 | src/app/MainWindow、HistoryWorkspace::prepareEventQuery | vtsuite-telemetry-ui、vtsuite-monitoring |
| 首屏数据、坐标、窗口与图例 | HistoryPlotDataReader、PlotRenderer、TelemetryPlotWindow | Native 图窗数据、history-figures、history-plot |
| 全量导出、文档和模板 | HistoryWorkspace、HistoryExportDialog、ReportWorkspace | HistoryService、history-export、report-template |

DSH 管理型号、资源目录、权限、UI 宿主、取消和工具注册。Qt 原生 SQLite 插件及历史算法由 VTSuite 构建，部署时使用随包的 Native Runtime。操作见 [遥测录制与历史查询](sqlite-history.md)。

历史图按当前子图的可视范围和像素宽读取。精确取点、原包、回放和完整导出始终能回到冻结查询中的实际观测。Web 绘图区使用差分编码的视窗数据，保留纳秒、物理序号和跨域断点；大于 JavaScript 安全整数范围的数值附带精确文本。

低频数据中的孤立点不会跨段连线。只有同一变量在每个连续域内至多有一个观测时，才使用孤立点路径。单条曲线不超过读取宽度的四倍时保留全部点。超过后按时间分桶，每桶保留首尾、原码和工程值的有效最小值与最大值，去重后按时间顺序绘制。代表点保留原样本身份。放大后重新读取窗口内的数据，原始记录和导出不变。

时间图和阶梯图按绘图区域宽度读取。跨度至少一天的全景图按曲线数分配约 12,000 个时间桶，每条最多 1,600 个桶。放大后按当前图宽读取。连续量保留首尾和极值，状态量保留稀疏跳变和密集活动带。XY/XYZ 仍使用原配对逻辑。

## 三天绘图和储存体积复测

测试目标 `history_recording_fixture` 链接本次 Release 的记录器、紧凑观测和 QSQLite。它在新的输出目录生成会话，不随产品安装。原始报文和派生记录均经正式写入及停止排空路径。

- `numeric` 沿用 VTM 的 `history_recorded_query_fixture`。三天含起止时刻，共 25,921 包，每 10 秒一包、每包 20 个 UInt16 字段，绘图选前 10 个。
- `mixed` 沿用 VTM 的 `state_transition_lod_benchmark --profile full` 的四数值、六状态取值和采样节奏。三天 2 Hz、518,400 包、5,184,000 条观测，中点切换来源时段。该绘图夹具把已解码字段与八字节序号报文分别交给记录器。完整物理字节解码与回放验收使用 numeric 的 40 字节原包。

```powershell
cmake --build .local/native-release --target history_recording_fixture
$env:QT_PLUGIN_PATH = (Resolve-Path .local/native-release/plugins).Path
& .local/native-release/history_recording_fixture.exe numeric "$env:TEMP/vtsuite-history-numeric"
& .local/native-release/history_recording_fixture.exe mixed "$env:TEMP/vtsuite-history-mixed"
```

在已配置的 Qt/MinGW 测试环境运行。每个输出目录的 native_fixture.json 含期望样本数、起止纳秒、十个变量 ID，以及原包库、观测库和协议文件的字节数。核查 compact_block 中的 samples 总和与 packet 表行数，分开记录查询缓存及工作期间的 WAL/SHM。用相同录制在 VTM 和安装后的 DSH 工作区先选来源、变量及全时间段，再从实际按钮点击计时到新窗口的十条曲线完成绘制。另记缩放和恢复完成时间，避免把已在屏幕上的上一张图计为新窗完成。

## XY 和 XYZ 的首次出图

三天混合 XY 使用 `numeric-f64` 作 X，其余九项作 Y。百万点 XYZ 直接使用 `history_xyz_fixture` 的三个坐标轴和整段录制。用安装后的「图像查询」类型菜单新建查询，从菜单项点击事件计到匹配新查询的完整轨迹、断段和孤点已绘制，再经过两个绘制帧。每次关闭旧结果并检查新 queryId。单独复测坐标缩放、拖动与数据库悬停。

单会话紧凑库中，若每个轴在同一时域、同一唯一时间戳都有真实观测，零时间差就是最近配对。读取器一次取得选中块，在内存中分列解码，再按 VTM 的分段、轴极值及局部偏差选取绘图代表点。显式时间缺口、非同步轴、同纳秒多帧或旧式库沿用通用配对。绘图请求的时间与序号上界仍来自冻结查询。每个代表点的各轴保留独立样本身份，精确明细和全量导出继续读取原观测。
