# VTSuite Library UI

DSH 0.2.1-rc.3 的正式 Client/Host 双面插件。通过 `@vtsuite/all` Bundle 安装，不能仅复制 client.tsx 到安装目录。

提供“型号”工作台、型号搜索与编辑、四类工程资源、文件/目录引用登记、路径与元数据更新、取消登记、文件搜索和正文读取。左侧“DSH”恢复原生对话管理器；右侧复用官方原生 Conversation Factory，每个型号关联原生 Workspace，可创建多段会话并保留旧会话。主目录准备、Git 选项与 Host 型号范围校验见 docs/model-workspace.md。

客户端通过严格 Typert Remote 描述符调用同一 `vtsuiteLibrary` Host 服务，原有 11 个 Agent 工具保持不变。没有第二套型号数据库、模拟聊天后端或全局 CSS 隐藏操作。具体使用和验收见仓库 docs/library-ui.md 与 docs/library-ui-validation.md。
