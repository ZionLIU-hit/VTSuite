# Git 分支选择器修复（0.5.3）

本次修复涉及 VTSuite 的 Agent 控件样式隔离，以及已安装的 `@linxin666/dsh-client-ui-git-graph@0.4.6` / `@linxin666/dsh-web-all@0.4.6` 的定向 pnpm 补丁。第三方插件来源为 https://github.com/zhu1090093659/dsh-web，Apache-2.0；许可证随 patches 分发。没有复制第二套 Git 管理器，也不修改 DSH 核心。

## 已确认问题

- 第三方解析器把 Git `branch.oid (initial)` 的未首次提交分支也返回空名称，界面因此误显示“分离 HEAD”。实际型号目录的 Git 状态为 `branch.head master`、`branch.oid (initial)`。
- 点击后等 `/git/branches` 返回才挂载弹层，等待阶段没有反馈；读取失败会一直不显示弹层。
- 0.4.6 弹层使用当前 DSH 不提供的部分主题变量，背景与焦点颜色失效。VTSuite 遥控页的通用控件样式也覆盖了内嵌原生 Agent。

## 改动

- 未首次提交的仓库保留真实分支名；真正 detached 仍保持无分支状态。
- 点击即挂载弹层显示加载状态，读取失败可见；分支读取请求 5 秒超时，关闭后可重试。没有给 Git 写操作增加自动重试。
- 搜索、空列表、失败和加载状态区分；读取期间禁用依赖结果的操作。没有分支提交时显示“当前分支尚无提交”。
- 使用 DSH 现有背景、边框、强调色和阴影变量；VTSuite 表单按钮/输入框样式限定在自己的主工作区，不覆盖原生 Conversation 中的控件。
- 修复同时覆盖独立 git-graph 客户端和 web-all 内嵌客户端，避免只修源码而日常聚合包仍运行旧代码。

## 安装与回退

先正常退出目标 DSH。在其原 DSH_HOME 下运行 ZIP 内 `Repair-DSHGitPicker.ps1 -DshCommand <官方dsh.cmd> -Profile <目标Profile> -StoreDirectory <原存储目录>`。脚本只为已安装的两个 0.4.6 包登记 pnpm 补丁，保留其他已有补丁和配置；其他版本会停止，不擅自升级。

随后正常启动 DSH。VTSuite Bundle 和这两个第三方补丁分别管理：只装 VTSuite 不会擅自修改未安装该插件的 Profile。

回退时退出 DSH，恢复脚本报告的备份中 `pnpm-workspace.yaml`、`pnpm-lock.yaml`，然后通过官方插件命令离线安装原锁定依赖。Bundle 可单独回退到 0.5.2。不删除 catalog、会话、分支或工作目录。

## 当前验证范围

- TypeScript 检查和三个分发 JS 的语法检查通过。
- 隔离真实 Git：未首次提交 master、两个已提交分支、实际 detached、工作区访问限制和原状态计数通过。未切换用户仓库。
- 挂起 fetch 测试确认只读分支请求约 5 秒取消并返回结构化失败。
- 已通过官方 pnpm 补丁安装到隔离 Profile。
- 真实窗口视觉与点击延迟仍需单独验收，不能由上述测试替代。
