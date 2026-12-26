# VTSuite 0.6.2 · 测试细则与 SQLite 遥测历史

Windows x64 Release。目标机需安装 DeepSeek Harness 0.2.1-rc.3 或 0.2.2-rc.5。原生 Runtime、SQLite 插件和离线文档运行时随 Bundle 提供。

**更新已安装的桌面插件**　关闭 DSH 和独立窗口，完整解压后双击 `Update-VTSuite-Desktop.cmd`。适用于本地 TGZ 安装的实体插件目录。需要恢复上一版时，关闭 DSH 后运行 `Update-VTSuite-Desktop.cmd -Rollback`。旧版开发链接与恢复说明见 [安装文档](docs/installation.md)。

**首次安装独立开发工作区**

1. 完整解压 ZIP，双击 **Install-VTSuite.cmd**，按提示选择已安装的 DSH。
2. 以后通过 **Start-VTSuite.cmd** 进入专用工作区。选择型号，登记并加载所需遥测协议。
3. 在遥测工作区开始、停止录制，在历史查询工作区打开录制目录，选择会话、变量及时间。可以从实时遥测行或监视事件带入查询草稿。

安装包包括综合库、型号工作台、遥控、遥测、监视、历史查询和测试细则。DSH 的 UI 和 Agent 共享本地 Runtime。

## 测试细则

在型号工作区打开 **测试细则**。编制时可导入 7 列、11 列或飞行程序 Excel，在预览中修正转换结果。遥测实时表和已配置的遥控指令也可以直接加入细则步骤。

提交后进入 **审核固化**，核对预检、版本差异和实际报文字节，再人工批准发布。草稿和已发布版本独立保存。在审核页选择发布版后，可以加入队列、直接执行或启动伴随判读。主动执行需要人工核对本批次选择和目标接口，启用单步确认的步骤会再次等待操作员。伴随判读可同时打开多个任务。

**运行监视** 左栏上方显示当前运行，下方显示测试队列。可在队列中启动待执行项，在运行台查看步骤状态和帧证据、填写异常解除原因，或打开历史查询继续追溯。运行结束后可在档案中导出 CSV、XLSX 或 Word。

- [安装、启动、指定 Profile 和型号库](docs/installation.md)
- [SQLite 录制、查询、备份与 Agent 工具](docs/sqlite-history.md)
- [型号主目录、资源和会话](docs/model-workspace.md)
- [综合库与型号工作台](docs/library-ui.md)
- [资源用途与登记](docs/resource-kinds.md)
- [综合库 Agent 工具](docs/agent-tools.md)
- [遥控 JSON-RPC 接口](docs/telecommand-api.md)
