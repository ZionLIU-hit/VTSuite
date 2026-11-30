# VTSuite 0.6.0

`codex/feature/vtsuite-state-monitor` 从 `2a92feb9a287ac12ebbd4dfba0ed4ba4f8f7e18f` 创建。新增独立“状态监视”插件，复用 VTM 1.9.0 的准则、模板、判读引擎、多会话与事件归档；接入遥测右键加入、浏览选取返回和公共事件。修复公共事件清空显示、遥测列宽拖动。实现映射、验证边界及遥测/遥控迁移缺口见 [状态监视迁移与验收](docs/state-monitor-migration.md)。版本维持 0.6.0，本分支不替换日常 Profile。

0.6.0 增加独立 VT 询问／自动推理设置，Agent 修改与 BIN 生成后同步已打开的工作台；参数表增加增删复制按钮并修复备注对齐。保留 0.5.5 的命名 BIN 保存流程。

0.5.5 的“保存 BIN”先选择目录和文件名，确认后保存、登记并加入工作集；支持按已登记的指令库目录打开 BIN。解析页面只保留紧凑的匹配结果、协议与指令信息及折叠 HEX。

0.5.4 将指令编辑上部调整为随工作区宽度变化的三列，移除固定总宽与输入框宽度上限；保留既有协议字段和保存流程。

本版隔离 VTSuite 表单与原生 Agent 控件样式；ZIP 另提供 `Repair-DSHGitPicker.ps1`，为已安装的 dsh-web 0.4.6 Git 分支插件修复未首次提交的分支显示、弹层加载与当前 DSH 主题。详见 `docs/git-picker-repair-0.5.3.md`。

0.5.4 为资料登记增加“遥控协议／遥测协议／指令库（BIN）”用途；遥控打开列表仅显示当前型号登记的遥控协议，并去除重叠登记。旧资料不自动分类，使用前可在型号页“修改”中指定用途。详见 [资料用途与遥控资源选择](docs/resource-kinds.md)。

VTSuite 是安装在 DSH 0.2.1-rc.3 或 0.2.2-rc.5 中的统一工作台。一个 `@vtsuite/all` Bundle 包含综合库、型号工作台、统一运行服务、公共事件、遥控服务与 Agent 工具、可独立关闭的遥控工作台。插件管理页使用中文名称，并展示各组件职责。

本版继承 0.4.2 专业工作流与 25 个遥控 Agent Tools，继续迁移固定 VTC 参考的 tw2/zlq、大端 ELF/SPARC、型号通信配置和自定义外层前缀。通信接口权威文件位于型号主目录 `.vtsuite/communications.json`；本机真实发送权限仍由 Runtime/Profile 控制。编辑器固定两列，成功消息采用悬浮 Toast，协议定义、编辑草稿与最近输入独立保存。导入由型号库管理，事件 JSONL 导出到型号数据来源。所有功能由 VTSuite 自身的 QCoreApplication Runtime 提供，不启动或连接独立 VTC/VTP/VTM，也不加载 QtGui/QtWidgets。UI 与 Agent 使用同一 API 和 CatalogService。

## Windows 安装

1. 完整解压 `VTSuite-0.6.0-telemetry-1.10-setup.zip`。
2. 双击 **`Install-VTSuite.cmd`**。安装器会查找已安装的 DSH，必要时弹出文件选择框。
3. 安装成功后会打开 VTSuite 专用工作区。以后双击 **`Start-VTSuite.cmd`** 启动。

安装作用于专用 Profile `vtsuite-runtime-telecommand-dev`。更新前请关闭该 Profile 的窗口及其启动终端。定位 DSH、已有自定义 Profile 和命令行选项见 [安装说明](docs/installation.md)。

Web 与 Desktop 可以共用同一份型号库。已有两端数据目录各自独立时，先更新并关闭两端，再双击 `Share-VTSuiteCatalog.cmd` 选择要共用的登记文件。详见 [型号库共用说明](docs/installation.md#共用网页端和桌面端的型号库)。

ZIP 中有插件 Bundle、安装／启动入口及说明。Bundle 包含 Windows Release Runtime、运行库和插件资源。

在“型号”中创建/选择型号、登记协议/BIN/固件。点击“遥控 ▾”管理整份协议库文件：先新建空 JSON，再在协议树中添加多条指令，统一保存。协议树只管理分类和指令，BIN 树只管理文件与工作集；中央“指令编辑／指令生成／指令解析”独立切换，保留草稿。选择内存修改或下卸类型的指令后，生成页自动进入对应专业工作区；底部公共事件默认展示发令和告警，右侧继续使用当前型号原生 DSH 会话。关闭遥控 UI 后 Host Tools/TC Core 仍可供消费者使用。

开发与测试默认仅允许 loopback 仿真，真实发令关闭。每次发送先生成不可变请求，再通过人工界面审核；Runtime 在唯一物理发送入口重新核验。普通 Agent 的 `approved=true` 无效。`LOCAL_UDP_WRITTEN` 仅说明本机 UDP 写入成功，设备执行结果未知。超时、崩溃、重启都不会自动重发。

构建源码：

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
# Native Release 构建及完整 Bundle 打包需要 Qt 6.8+（本版验证 6.11.1）与匹配 MinGW。
$env:VTSUITE_QT_ROOT = '<Qt>\6.11.1\mingw_64'
$env:VTSUITE_COMPILER_BIN = '<Qt>\Tools\mingw1310_64\bin'
$env:VTSUITE_NINJA = '<ninja.exe>'
$env:VTSUITE_DOCUMENT_PYTHON_ROOT = '<Python 3.13，含 python-docx、lxml、xlrd、xlwt 的离线构建输入目录>'
pnpm pack:bundle
ctest --test-dir .local/native-release --output-on-failure
```

首次运行 Native 测试前可单独运行 `scripts/Build-Native.ps1`；`pnpm test` 不以缺少 EXE 为成功，不创建 JS 假服务。`pnpm build` 编译 Host/Client；`pnpm build -- --native` 或 `pnpm pack:bundle` 才执行原生构建。打包在临时 hoisted 目录中仅收集正式文件，不复制开发 node_modules，不依赖 workspace 链接。DSH SDK 由固定版本 DSH 提供，离线包不另外安装一套 SDK。

- [本版安装、卸载和组件启用](docs/runtime-installation.md)
- [0.5.4 UI、通信与安装验收矩阵](docs/ui-transport-migration.md)
- [0.4.2 历史控件对应与证据](docs/vtc-exact-interactions.md)
- [0.4.1 历史工作流报告](docs/vtc-workflow-parity.md)
- [本版架构、源码依赖、阶段记录和证据边界](docs/runtime-telecommand.md)
- [遥控 JSON-RPC API 及示例](docs/telecommand-api.md)
- [本分支 API/Tool 逐项核对](docs/tc-api-tool-audit.md)
- [本分支定向验证与未发布范围](docs/tc-agent-api-validation.md)
- [25 个默认遥控 Agent 工具及示例](docs/telecommand-agent-tools.md)
- [与旧 VTC 的能力对照及验收](docs/runtime-acceptance.md)
- [原 11 个综合库工具](docs/agent-tools.md)
- [综合库数据与格式支持](docs/library-mvp.md)
- [型号主目录与原生工作区/会话](docs/model-workspace.md)

本轮不实现 Test 服务、测试序列、条件判发、遥测判读、自动全文索引、文件监听或 Gitea。XML 适配保留来源行为与警告；某些导入格式保存需明确确认转换。已登记、已打开、已读取/解析及完整性验证分别显示，不能相互替代。最终验收结论及尚未证明的运行环境范围以验收报告为准。
