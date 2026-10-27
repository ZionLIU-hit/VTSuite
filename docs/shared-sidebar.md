# 常驻统一侧栏与主题修复（0.2.1）

基线为 0.2.0 的 `74a4c83eb46c142fd22716f7a7ee57d09ddad14e`。本次仅改造客户端组合、主题和 UI 内存状态；CatalogService、Agent 工具、读取/搜索/原生打开业务实现及数据格式均未改动。

## 先验证官方占位

本机 DSH 0.2.1-rc.3 的 SlotCore 要求一个子 Slot 只有一个声明者，重复声明 `sidebar.workspaces` 会明确拒绝。独立挂载探针通过官方 Bundle 补丁停用内置 `ui-sidebar` 展示入口，由新的 sidebar 入口声明 `sidebar.workspaces`，继续由官方 ui-workspace 插件填充它。

实际探针中原生工作区和会话列表成功显示；连续 50 次内容切换后，侧栏挂载计数 1、卸载计数 0，原生搜索内容保留。这一步完成后才进行完整改造。

## 正式组合

- `SharedSidebar` 一次注册并常驻。第一列固定包含型号、DSH、新会话、插件、自动化任务及原生账号/设置入口。
- 第二列是同一个资源管理器外框。型号和原生工作区两个内容面板均保持挂载，通过自身容器可见性切换，未使用全局 CSS 隐藏 DSH 侧栏。
- DSH 模式调用官方 `sidebar.workspaces`，传入其公开的 wide/expandSidebar 契约；没有复制会话管理器。新会话通过 uiWorkspace.startSession，主内容继续使用官方 Conversation。
- 内置 ui-sidebar 的展示入口在 Bundle 组合层停用，以转移占位声明权；原生工作区、会话、设置、品牌和系统面板模块保留。移除整个 VTSuite Bundle 后，默认组合恢复原生侧栏。
- 第二列展开、收起和宽度沿用同一 layout 服务；切换页面不注册或销毁侧栏。
- 型号选择和资料查询使用原有客户端 Controller 的内存状态。型号列表、原生工作区列表和型号主区分别保存滚动位置；当前 DSH 会话与聊天历史仍由官方组件维护。没有把这些 UI 状态写入 catalog.json。

## 统一主题

工作台自身的底色、层级面板、边框、文字、按钮、状态和导航均取自实际存在的 DSH 主题变量，例如 `--dsw-specific-sidebar-fill`、`--dsw-alias-bg-base`、`--dsw-alias-bg-layer-1`、`--dsw-alias-label-primary`、`--dsw-alias-state-business-primary`。状态浅底由这些变量混色，不再固定为浅色十六进制颜色。

主题测试通过原生设置面板切换浅色/深色，验证两个页面；结束后恢复测试前的“跟随系统”。没有直接改写全局主题属性或覆盖原生聊天 CSS。

## 实际验证

- 原生会话新建、搜索、打开已有会话及真实综合库工具调用通过。
- 型号新建、目录和文件登记、分类展示、资料搜索及正文读取通过。
- 完整界面连续切换 50 次：导航相同，第二列实测宽度始终 223.5px；整体左侧轨道 280px。页面中各只有一个 SharedSidebar、型号面板、原生面板和本插件样式表。
- 型号列表滚动位置 1012、主区位置 46.5 在 50 次切换前后完全相同；型号、资料查询词、原生搜索词和当前会话均保留。
- 在小窗口中使原生列表产生实际滚动，位置 29 在模式切换后保持 29。
- 浅色和深色下，两个页面使用相同导航、外框和主题变量；同主题截图已保存。
- 原有业务测试继续执行，具体结果随本机交付证据提供。

## 安装、停用与数据

普通开发安装使用独立 Profile，默认名为 `vtsuite-shared-sidebar-dev`。更新已有 Profile 时保留 catalogPath。日常 Desktop 需先退出，再使用安装自带的官方 CLI 向 desktop Profile 添加构建 Bundle，并在其 dsh.profile.bundles 中启用 @vtsuite/all；先备份 Profile 和登记 JSON。

本次日常部署按用户选择沿用第二阶段现有登记库的原路径，不复制、不转换记录；停止先前使用同一文件的开发 Host，避免同时写入。保留原有第三方插件依赖、配置和型号资料。

本机常规离线 add 因既有 billion-context 的锁记录与已安装版本不一致而失败，失败未改动原配置。最终使用官方 `dsh plugin --profile desktop link <完整构建包目录>` 注册已解压的独立运行包；没有链接源码 workspace，也没有安装新 SDK。该方式由 DSH/pnpm 维护包链接和 Bundle 清单。

本地目录链接的行为参见 [pnpm 官方文档](https://pnpm.io/cli/link)。本包已包含运行所需的非 DSH JavaScript 依赖；DSH/Cordis 接口由安装自带的 Host 提供，实际 Desktop 已验证加载。

部署后逐项确认原 9 个插件的依赖声明与实际安装版本号一致、原有 Bundle 清单保留、原补丁内容保留。pnpm 将 billion-context 的旧锁记录对齐到原先已安装的 0.1.208，未改变其实际版本号。日常 Desktop 原生窗口中已加载 VTSuite 工作台，显示现有 2 个型号、6 个可访问来源及原会话历史；打开工作台后原登记 JSON 字节仍与安装前一致。

安装日志仍报告原有 `@deepseek-ai/dsh-mcp-client@0.2.0-rc.2` 与当前 DSH 的兼容警告。本次保持该插件版本、配置和既有兼容授权状态，不额外授予版本豁免。工作台已在实际 desktop Profile 中激活验证。

如果只在补丁中单独禁用替代侧栏的 UI 行，应同时恢复 `ui-sidebar` 的 disabled=false；整体卸载 Bundle 会自动移除其组合补丁。原有 11 个 Agent 工具不依赖侧栏是否显示。
