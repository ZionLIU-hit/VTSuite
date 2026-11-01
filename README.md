# VTSuite 0.6.0

VTSuite 是基于 DSH Desktop 的独立插件化测试工作台，面向型号资源管理与遥控业务操作。当前仓库版本为 **0.6.0**，通过统一 Bundle `@vtsuite/all` 集成综合库、型号工作台、原生运行服务、公共事件、遥控服务及 Agent 工具、遥控工作台。各组件可按需启用。

本项目的运行进程、数据与服务独立于原有 VTC/VTP/VTM，不依赖启动这些程序。VTSuite UI 与 Agent 工具使用统一业务 API 和型号资源目录。

## 0.6.0 功能

### 型号与综合库

- 创建和切换型号，登记并管理工程资料、遥控协议、BIN 指令库和固件等资源；沿用 DSH 原生工作区与会话。
- 协议树负责分类与指令，BIN 树负责文件和工作集；资源使用当前型号登记的来源，不与其他型号混用。
- 综合库服务、遥控工作台和运行服务按组件启用；关闭遥控界面后，已启用的遥控服务与 Agent 工具仍可由其他组件调用。

### 遥控协议、指令与 BIN

- 支持协议资源导入、整库编辑、指令与分类管理、参数编辑、编码预览、BIN 生成与反解；保留内存修改、内存下卸及固件符号查询工作区。
- 指令编辑上部布局随工作区宽度自动调整为三列、两列或单列；参数表提供添加、复制、删除和字段编辑入口，备注与表格列对齐。
- “保存 BIN”先选择已登记目录及文件名，确认后写入、登记并加入工作集。多条物理指令按顺序使用编号文件名保存；保存操作不自动发送。
- BIN 目录按需读取元数据，支持浏览、刷新、内容验证及基于明确协议的反解；不在列表刷新时批量读取报文字节或计算完整哈希。

### VT 任务决策与工作台同步

- 提供独立的 **“VT 询问／自动推理”** 模式，设置保存在当前 Runtime Profile，不修改 DSH 全局访问模式或用户指令文件。
- “询问”模式在必要信息缺失时请求补充或确认；“自动推理”模式可为当前任务补齐有依据的信息，并通过 `inferences` 记录推断。型号范围、固件身份、指令歧义、版本冲突和发送审核仍受约束。
- Agent 成功修改协议、生成或导入 BIN、更新工作集后，已打开的遥控页面会按当前资源的修订/文件元数据定期同步。发生外部修改时保留未保存草稿并提示，不静默覆盖。
- 当前资源同步不是对全部工程资料进行全文索引，也不是通用的文件系统监听。

### Agent、Runtime 与公共事件

- 默认提供 **25 个遥控 Agent Tools** 与 **11 个综合库 Agent Tools**，覆盖资源查找、协议/指令查询与编辑、指令预览与生成、固件符号、BIN 管理、运行状态及事件查询等操作。
- 业务核心由独立的 Qt `QCoreApplication` Runtime 提供；通过受控本地 IPC/JSON-RPC 与 DSH Host 通信，不依赖 Qt Widgets 或独立 VTC 程序。
- 公共事件记录支持按型号查询、分页、筛选及 JSONL 导出。发令结果 `LOCAL_UDP_WRITTEN` 仅代表本机 UDP 写入成功，不代表设备执行成功。
- 真实设备发令默认关闭。开发测试使用 loopback；物理发送前需要人工界面审核，运行期再次核验请求与授权。超时、崩溃或重启不会自动重发。

详见 [0.6.0 VT 决策设置与工作台同步](docs/vt-policy-sync-0.6.0.md)。

## 运行环境与安装

- 运行环境：Windows x64，已安装 **DSH Desktop 0.2.1-rc.3**。
- 0.6.0 打包产物名称：`artifacts/vtsuite-all-0.6.0.tgz` 和 `artifacts/VTSuite-0.6.0.zip`。ZIP 包含 Bundle、安装/启动/卸载脚本及使用说明；实际文件需通过对应构建/打包流程生成。
- 目标机安装已构建包不需要 Qt SDK、编译器、Python 或原 VTC 源码；VTSuite 本地功能可离线使用，Agent 模型通信仍取决于所配置的模型服务。

解压 ZIP 后，在脚本所在目录执行：

```powershell
$dsh = '<DSH安装目录>\\resources\\runtime\\cli\\bin\\dsh.cmd'
.\Install-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-runtime-telecommand-dev
.\Start-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-runtime-telecommand-dev
```

默认使用独立 Profile，不直接更新日常 DSH Desktop。已存在的型号目录、会话、配置和其他插件应予保留；在安装、更新和卸载前先关闭对应 Profile。

## 基本使用

1. 在“型号”工作台创建或选择型号，登记协议、BIN 目录及需要的固件等资源。
2. 在“遥控”工作台打开当前型号的协议库，编辑指令并预览编码；按需执行普通指令生成、内存修改或下卸，选择目录与文件名保存 BIN。
3. 通过 BIN 工作集查看或反解指令文件；Agent 可以调用同一业务 API 辅助查找、编辑和生成。需要发送时由受控界面审核具体报文与目标。

## 源码构建与验证

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test

# Native Release 构建需要 Qt 6.8+、匹配的 MinGW 与 Ninja；
# 当前项目使用 Qt 6.11.1 / MinGW 13.1.0 的构建配置。
$env:VTSUITE_QT_ROOT = '<Qt>\\6.11.1\\mingw_64'
$env:VTSUITE_COMPILER_BIN = '<Qt>\\Tools\\mingw1310_64\\bin'
$env:VTSUITE_NINJA = '<ninja.exe>'
pnpm pack:bundle
ctest --test-dir .local/native-release --output-on-failure
```

`pnpm build` 构建 Host/Client；`pnpm pack:bundle` 包含原生构建与 Bundle 打包。原生运行期和最终安装包不能用仅供测试的假服务替代。

## 文档

- [0.6.0 VT 决策模式及自动同步](docs/vt-policy-sync-0.6.0.md)
- [型号工作区和会话关联](docs/model-workspace.md)
- [资源用途与遥控资源选择](docs/resource-kinds.md)
- [遥控 JSON-RPC API](docs/telecommand-api.md)
- [遥控 Agent 工具清单及示例](docs/telecommand-agent-tools.md)
- [综合库数据与格式支持](docs/library-mvp.md)

## 当前范围与限制

0.6.0 尚不包含遥测 TM 服务、测试 Test 服务、测试序列执行、条件判发、遥测自动判读、通用全文索引或全目录文件监听。部分旧协议导入格式在保存时需要明确确认转换。真实设备发送和独立干净 Windows 环境的完整验收不能由现有本机/loopback 测试替代。
