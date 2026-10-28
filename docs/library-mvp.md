# 综合库行为与限制

型号包含 `id/code/name/description/createdAt/updatedAt`。名称和编码可修改，ID 不变。名称和编码不要求唯一，选择时应使用 `modelId`。

来源包含 `id/modelId/type/absolutePath/displayName/category/tags/createdAt/updatedAt`，其中 type 是 `file` 或 `directory`。一个型号可以登记多个文件和目录；重复登记同一型号下的同一路径会返回已有来源。修改元数据使用 update。修改路径保留 sourceId，下一次操作立即解析新路径；原来的资源 ID 也按新来源重新验证。改变来源类型后，需要重新搜索取得有效资源 ID。

只保存引用，不复制资料、不重命名、不建立 Git 仓库，不修改 Word、Excel、PDF。取消登记只删除 JSON 来源记录。文件暂时丢失或无权限时登记保留，来源列表显示不可访问状态。

默认登记文件为 `%LOCALAPPDATA%\VTSuite\library\catalog.json`。开发 Profile 使用独立 `catalogPath`，见 installation.md。JSON 带 `schemaVersion: 1`。所有修改在单个服务内串行执行，写入同目录唯一临时文件、flush、关闭后 rename 替换。无效 JSON 或不支持的 schema 拒绝修改并保留原文件。一个 catalog 文件应只由一个运行中的 Host 写入；不同 Profile 应分配不同文件。

搜索在请求时遍历登记目录，匹配文件名、相对路径、来源名称、分类、标签。它不会匹配正文，也不会预先登记每个文件。新文件和改名在下一次搜索生效；不代表存在后台自动索引。跳过 `.git`、`~$` Office 临时文件以及符号链接/Junction。

默认限制：扫描 10,000 个目录条目、12 层子目录、5 秒、30 个结果。每次 limit 可设为 1–100。插件配置 `maxEntries` 范围 1–100,000，`maxDepth` 0–32，`timeoutMs` 1–30,000。条目数包含目录和被跳过的条目，避免大目录无限扫描。限制和不可访问条目导致 `PARTIAL_RESULT`，并给出 `reasons`、`warnings` 和 `visited`。没有承诺目录遍历顺序或穷尽结果。

资源返回 `resourceId/sourceId/modelId/filename/relativePath/absolutePath/extension/size/modifiedAt/exists`。resourceId 不是访问密钥：不能通过伪造 ID 访问登记范围外路径。执行前检查来源、类型、逐级链接、realpath 及 `path.relative` 目录边界；禁用路径穿越、ADS、设备路径、符号链接和 Junction。有效来源下的普通资料才可读取和打开。

正文格式：

| 格式 | 行为 |
| --- | --- |
| txt/md/json/xml/csv/log/yaml/yml | UTF-8（含 BOM）、带 BOM 的 UTF-16 LE/BE；UTF-8 无效时尝试 GB18030，并返回编码提示。拒绝 NUL 二进制内容。 |
| docx | mammoth 提取 Word 正文，不还原复杂版式。 |
| pdf | 固定 PDF.js 解析可选择文字的 PDF；最多 500 页。无文字时明确提示可能为扫描版，不执行 OCR。损坏/加密或无法解析的 PDF 返回 READ_FAILED。 |
| xlsx | ExcelJS 提取工作表、行号、列号及单元格文字；公式只取文件保存的结果，不重算。 |
| 其他 | UNSUPPORTED_FORMAT，包括 doc/xls、图片、脚本、可执行文件、快捷方式。 |

读取每次访问当前磁盘，不复用持久正文缓存；外部编辑保存后再次读取即可看到更新。分页在文件修改后应从 offset=0 开始。文件上限 32 MiB，提取正文最多 2,000,000 字符，文档解析 Worker 限时 15 秒、V8 heap 上限 256 MiB，取消时终止 Worker。单次 `maxChars` 为 1–32,000，默认 8,000。`nextOffset: null` 表示当前已提取文字末尾；`extractionTruncated` 表示文件后部未提取，不能把它理解为已读完全文。

定位与打开调用 DSH `revealNativePath`、`openNativeAssociatedPath`，传递取消信号。无桌面时返回 `UNSUPPORTED_HOST`。Windows Services 会话被拒绝；DSH 自身的 Windows 可用性探测主要基于平台，因此正常用户桌面仍须实际检查。`OPEN_REQUEST_ACCEPTED` 仅表示系统接收请求，不能证明 Word 已加载。未安装默认关联程序、网络盘断开、Windows 长路径策略等仍可能导致本机失败。

型号还可以包含可选 `agentSessionId`，由工作台保存 DSH 会话关联。已有 schemaVersion=1 文件没有该字段也可直接使用，原有型号/来源 ID 不变；DSH 自己保存消息和工具调用历史。

0.2.0 已实现综合库管理工作台，参见 library-ui.md。当前试验目录选择、后台扫描/全文索引、文件变更监听、同步、OCR 和宏执行仍未实现。

0.3.0 增加可选 `rootPath`、`workspaceId`、`agentSessionIds`，既有 schemaVersion=1 和稳定 ID 继续兼容。主目录准备和权限范围见 [工作区整合说明](model-workspace.md)。
