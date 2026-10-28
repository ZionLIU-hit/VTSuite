# VTSuite

VTP、VTC、VTM 后续整合的独立 DSH 聚合插件项目。当前版本 **0.3.0** 包含综合库 Host、11 个原生 Agent 工具，以及独立客户端插件提供的**型号与工程资源工作台**。

已实现：型号创建/查询/修改，文件与目录登记/修改/取消，按文件名、相对路径、分类和标签按需搜索，实时正文读取/分页，Windows Explorer 定位与默认程序打开。原始资料保留在原位置；插件不复制、改名、修改或自动升版。

支持正文：TXT、MD、JSON、XML、CSV、LOG、YAML/YML、DOCX、可选择文字的 PDF、XLSX。无 OCR、旧版 DOC/XLS、宏执行或复杂版式还原。默认登记 JSON 为 `%LOCALAPPDATA%\VTSuite\library\catalog.json`，可为开发 Profile 配置独立位置。

运行环境：DSH Desktop **0.2.1-rc.3** 的 Windows Host。安装入口是 `@vtsuite/all` 的完整 `.tgz` Bundle，不依赖 VTP/VTC/VTM 运行，也不需要独立 MCP Server、数据库服务或新增 Electron 应用。

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm pack:bundle
```

将 `artifacts/VTSuite-Library-0.3.0.zip` 解压，在 PowerShell 中运行：

```powershell
$dsh = '<DSH安装目录>\resources\runtime\cli\bin\dsh.cmd'
.\Install-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-model-workspace-dev
.\Start-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-model-workspace-dev
```

安装后点击左侧“型号”进入工作台：新建或选择型号、添加真实文件和目录、按分类管理工程资源，并在右侧使用原生 DSH Agent。点击“DSH”在同一个常驻资源管理器中显示原生工作区和会话列表，主内容仍为原生对话。UI 与 Agent 共用同一份登记数据，Agent 新登记的资料会在工作台刷新显示。

也可以在 DSH 普通对话中说：“使用 VTSuite 综合库工具，新建型号天问二号”，再登记目录并搜索、读取资料。原有 11 个 `vtsuite_` 工具保留。新建型号指定主文件夹后自动补齐工程目录，并关联一个原生 DSH Workspace；可创建多段会话，历史和文字草稿由 DSH 保存；工作台不另建聊天系统或型号数据库。

- [安装、更新和卸载](docs/installation.md)
- [数据模型、格式支持和限制](docs/library-mvp.md)
- [全部 Agent 工具和调用示例](docs/agent-tools.md)
- [架构与项目结构](docs/architecture.md)
- [型号主目录、工作区与会话整合](docs/model-workspace.md)
- [统一侧栏与主题修复历史](docs/shared-sidebar.md)
- [工作台使用说明](docs/library-ui.md)
- [客户端组合与会话设计](docs/library-ui-architecture.md)
- [第二阶段验收](docs/library-ui-validation.md)
- [第一阶段历史验收](docs/validation.md)

当前未实现当前试验目录切换、自动全文索引、文件监听及 Gitea 版本管理。工作台使用按需文件名搜索和当前磁盘正文读取；每 3 秒刷新的只是登记和来源可访问状态。运行边界与实际证据见验收文档。
