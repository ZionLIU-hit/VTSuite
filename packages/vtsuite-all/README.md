# VTSuite 0.6.1 · SQLite 遥测历史

Windows x64 Release。目标机需安装 DeepSeek Harness 0.2.1-rc.3 或 0.2.2-rc.5。原生 Runtime、SQLite 插件和离线文档运行时随 Bundle 提供。

1. 完整解压 ZIP，双击 **Install-VTSuite.cmd**，按提示选择已安装的 DSH。
2. 以后通过 **Start-VTSuite.cmd** 进入专用工作区。选择型号，登记并加载所需遥测协议。
3. 在遥测工作区开始、停止录制，在历史查询工作区打开录制目录，选择会话、变量及时间。可以从实时遥测行或监视事件带入查询草稿。

安装包包括综合库、型号工作台、运行服务、公共事件、遥控、遥测、监视和历史查询插件。DSH 的 UI 和 Agent 共享本地 Runtime。

- [安装、启动、指定 Profile 和型号库](docs/installation.md)
- [SQLite 录制、查询、备份与 Agent 工具](docs/sqlite-history.md)
- [型号主目录、资源和会话](docs/model-workspace.md)
- [综合库与型号工作台](docs/library-ui.md)
- [资源用途与登记](docs/resource-kinds.md)
- [综合库 Agent 工具](docs/agent-tools.md)
- [遥控 JSON-RPC 接口](docs/telecommand-api.md)
