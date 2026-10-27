# 验证记录

验证日期：2026-10-27，Windows 本机。使用独立 worktree 和 `codex/feature/vtsuite-local-library-mvp` 分支。

## 自动化

`pnpm test`：**12 项通过，0 失败，0 跳过**。测试先构建，再使用构建后的 Library 运行，包含：

- 型号、来源 JSON 持久化，重新创建服务后恢复；型号修改保持 ID。
- 来源文件/目录登记、路径修改、取消登记；比对原文件字节及取消后的文件存在性。
- 中文、英文、空格、子目录、分类/标签、型号范围、新增和改名的按需搜索。
- 实际 DOCX、可选择文本 PDF、XLSX、UTF-8/BOM、UTF-16、GB18030、XML/CSV/YAML；字符分页与外部文件替换后读取。
- 条目数、深度、时限、返回数量限制及 PARTIAL_RESULT。
- 无效 resourceId、路径穿越、绝对路径注入、ADS、真实 Windows Junction、删除文件和来源丢失。
- 在临时文件上设置/恢复 Windows ACL，真实读取失败返回 PERMISSION_DENIED。
- 原生打开适配器传入正确路径，无桌面拒绝，可执行文件拒绝。
- 解析 Worker 取消、并行登记写入、损坏 JSON 不被覆盖。
- 官方 DSH ToolRuntime 的 `ctx.tools.execute`、参数校验、结构化输出和 Cordis 插件卸载后的工具注销。该单测仅对 prompt assembly 做最小 stub，没有 mock 工具执行。

`pnpm typecheck`、`pnpm build` 通过。

## 本机 DSH 安装与普通对话

使用已安装 Desktop 携带的 **0.2.1-rc.3 CLI/Host**，创建独立 `vtsuite-library-dev` Profile，基于官方 web 模板。没有修改 DSH 安装目录，也没有向日常 desktop Profile 安装本插件。

通过 `dsh plugin --profile vtsuite-library-dev add <完整tgz路径>` 安装真实 Bundle，`--dump-config` 正确解析到安装目录内的子插件入口，正常启动没有 VTSuite 激活错误。原生浏览器对话使用真实 DeepSeek 模型与真实工具，不使用模拟模型。

会话验收结果：

| 步骤 | 证据与结论 |
| --- | --- |
| 创建“天问二号” | 模型调用 vtsuite_model_create，返回 modelId，隔离 JSON 中可见记录。通过。 |
| 登记技术资料目录 | vtsuite_source_register 返回真实目录、来源 ID。通过。 |
| 搜索“姿态控制” | vtsuite_resource_search 返回中文且含空格的真实 DOCX、完整路径及修改时间。通过。 |
| DOCX 正文与摘要 | vtsuite_resource_read 返回“姿态测量、三轴闭环控制和故障处理。版本一。”，模型据此回答。通过。 |
| Explorer 定位 | vtsuite_resource_locate(revealInExplorer=true) 后，实际资源管理器窗口打开正确目录并选中文档；已截图。通过。 |
| 默认程序打开 | vtsuite_resource_open 返回 OPEN_REQUEST_ACCEPTED；Windows 弹出 DOCX 应用选择提示。已确认原生请求到达系统，但本次没有证明无需交互直接完成 Word 加载，不能标为完全通过。 |
| Word 保存后重读 | 随后通过 Word 桌面的“打开”对话框加载测试文档，实际追加“【Word桌面保存验收】版本二：外部修改已经生效。”并 Ctrl+S 保存、关闭。再由普通 DSH 对话调用 read，真实 tool/result 中含新增文字和新修改时间。通过；不将手动 Word 打开冒充前一步默认关联自动打开。 |
| 重启恢复 | 停止并重新启动 Host，恢复同一普通对话，再调用 model_list、source_list、search、read；型号 ID、来源 ID、resourceId 不变，仍能读取版本二正文。通过。 |

本地会话 ID 为 `78ba73fe-31ef-4c1a-ae4d-27f2d12e0400`。原始会话、截图和临时资料保留在本机忽略目录，未提交用户路径、账户信息、凭证或资料文件。公开文档只记合成测试正文及结论。

## 最终包与生命周期

从实际 ZIP 解压后执行包内 Install-VTSuite.ps1，官方插件管理器安装其中 `.tgz`，直接逐字节比较已安装的两个运行文件与最终构建文件一致，没有复用源码链接或旧版本缓存。

在真实完整 DSH Host 中，通过 `scripts/profile-smoke.mjs` 诊断 overlay 执行官方 `ctx.tools.execute`，11 个工具均存在，DOCX/XLSX/PDF/JSON 搜索、正文读取、路径查询全部返回 OK。使用另一份 `disabled: true` overlay 启动后，11 个工具全部不存在，禁用检测通过。该诊断脚本不属于发布插件，不会随安装加载。

首次安装另建专用 install-smoke Profile，验证从官方带注释的 `[]` 空补丁正确生成综合库配置，`--dump-config` 成功。日常 desktop Profile 的插件配置没有修改。

## 验收边界

插件安装、注册表执行、普通 Agent 对话、Explorer 选中及 Word 桌面修改保存是不同证据层；分别记录。默认关联打开受 Windows 首次应用选择提示影响，这一步仍需在用户选定关联后人工确认。

本期无完整综合库管理页面，也没有当前试验目录、后台索引或文件监听。不能将按需搜索/读取称为后台自动刷新。
