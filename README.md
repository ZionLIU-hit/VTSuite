# VTSuite

VTP、VTC、VTM 后续整合的独立 DSH 聚合插件项目。第一阶段交付 **VTSuite Library / 综合库**，以本地资料引用登记和 DSH 原生 Agent 工具为核心。

已实现：型号创建/查询/修改，文件与目录登记/修改/取消，按文件名、相对路径、分类和标签按需搜索，实时正文读取/分页，Windows Explorer 定位与默认程序打开。原始资料保留在原位置；插件不复制、改名、修改或自动升版。

支持正文：TXT、MD、JSON、XML、CSV、LOG、YAML/YML、DOCX、可选择文字的 PDF、XLSX。无 OCR、旧版 DOC/XLS、宏执行或复杂版式还原。默认登记 JSON 为 `%LOCALAPPDATA%\VTSuite\library\catalog.json`，可为开发 Profile 配置独立位置。

运行环境：DSH Desktop **0.2.1-rc.3** 的 Windows Host。安装入口是 `@vtsuite/all` 的完整 `.tgz` Bundle，不依赖 VTP/VTC/VTM 运行，也不需要独立 MCP Server、数据库服务或新增 Electron 应用。

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm pack:bundle
```

将 `artifacts/VTSuite-Library-0.1.0.zip` 解压，在 PowerShell 中运行：

```powershell
$dsh = '<DSH安装目录>\resources\runtime\cli\bin\dsh.cmd'
.\Install-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-library-dev
.\Start-VTSuite.ps1 -DshCommand $dsh -Profile vtsuite-library-dev
```

在 DSH 普通对话中说：“使用 VTSuite 综合库工具，新建型号天问二号”，再登记真实文件目录，搜索“姿态控制”，读取搜索结果并请求定位或打开。注册表中的 11 个 `vtsuite_` 工具无需打开管理页面即可调用。

- [安装、更新和卸载](docs/installation.md)
- [数据模型、格式支持和限制](docs/library-mvp.md)
- [全部 Agent 工具和调用示例](docs/agent-tools.md)
- [架构与项目结构](docs/architecture.md)
- [实际验证证据与边界](docs/validation.md)

本期没有独立综合库管理页面、当前试验目录切换、自动扫描/全文索引和文件监听。后续功能以独立子插件加入聚合 Bundle。本版的自动化和真实桌面证据见验收文档，不将测试适配器返回成功当作桌面通过。
