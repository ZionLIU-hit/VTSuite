# VTSuite

DSH 聚合插件，包含综合库 Host、11 个工具和客户端管理工作台。请通过 DSH 插件管理器安装本目录的构建包。

构建：在源码仓库根目录执行 `pnpm install --frozen-lockfile`、`pnpm pack:bundle`。

安装：`dsh plugin --profile <开发Profile> add <vtsuite-all-0.2.0.tgz绝对路径>`。

需要 DSH `0.2.1-rc.3` 的 Windows Host。插件只登记资料引用，不复制、改名或修改原始资料。
启用后可在普通 Agent 对话中使用 11 个 `vtsuite_` 工具。
正文支持 TXT/MD/JSON/XML/CSV/LOG/YAML、DOCX、可选择文本的 PDF、XLSX。
文件默认保存在 `%LOCALAPPDATA%\VTSuite\library\catalog.json`；隔离 Profile 应配置独立 `catalogPath`。

完整使用说明见源码仓库 README 及 docs/。

安装后点击“型号”进入工作台，点击“DSH”返回原生对话。右侧 Agent 复用 DSH 原生会话，UI 与工具共用登记数据。
