# 架构

VTSuite 是独立的 pnpm workspace，旧 VTP、VTC、VTM 仅提供未来领域背景，本项目不复制或依赖三端源码、运行进程及数据。

```text
packages/vtsuite-all       DSH Bundle，声明 cordis.patch.yml
  plugins/library         构建时放入的完整 Library 运行文件
  plugins/library-ui      构建时放入的客户端、Host Remote 和包清单
packages/vtsuite-library
  src/catalog             JSON 型号与来源登记
  src/search              按需遍历、稳定 resourceId、真实路径校验
  src/readers             文本解码、受限文档解析 Worker
  src/native              DSH 原生文件关联与 Explorer 定位
  src/tools               参数描述、业务映射和结构化结果
packages/vtsuite-library-ui
  src/client.tsx          型号工作台、资源管理器、编辑窗口与原生 Agent 容器
  src/index.ts            Host Remote 适配器
  src/remote.ts           严格参数/结果 schema 与 Typert 描述符
  src/styles.css          仅作用于工作台自身组件的样式
scripts                   构建、打包和 Windows 安装入口
tests                     真实格式文件生成及业务/注册表测试
docs                      安装、行为、工具和验收说明
```

Bundle 以官方 `dsh.bundle.patch` 声明补丁。补丁中的相对插件路径由 DSH 相对于已安装 Bundle 解析。Library 和文档解析依赖经过 esbuild 打包，Bundle 不包含 `workspace:` 依赖或指向源码的链接；仅 DSH/Cordis 原生接口由 Host 提供。Library 同时有自己的独立包清单和构建入口。

`CatalogService` 管登记；`ResourceResolver` 统一校验所有读取、定位和打开目标；`ResourceSearchService` 管按需搜索；`ResourceReaderService` 处理分段读取；`NativeFileService` 使用 DSH 的原生 API。Host 将同一组实例提供为 `vtsuiteLibrary`。UI 的正式 Remote 适配器通过真实 ToolRuntime 调用这些工具；目录打开、型号移除及会话关联也复用同一服务。客户端不读取 catalog.json，工具层不拼接 shell 命令。

所有工具通过 `ctx.tools.register(defineTool(...))` 注册到全局，普通 Agent 对话无需打开任何综合库页面。Cordis 跟随插件生命周期回收注册效果。目录资源 ID 使用 `sourceId + 规范相对路径` 的可逆编码，不建立文件正文缓存。每次操作重新取得登记和当前磁盘状态。

文件名搜索与正文提取是两个独立操作。没有全文索引、语义索引、后台监听或自动版本管理。

0.2.0 的工作台是独立的正式 Client/Host 双面插件，通过 `dsh.client`、主面板/侧栏 Slot、Typert Remote、SessionProvider 和 conversation.content Factory 组合。型号模式替换自身占位内容，返回 DSH 时释放侧栏注册并恢复原生对话管理器。没有修改 DSH 核心源码，也没有用全局 CSS 隐藏原生页面。详见 library-ui-architecture.md。

后续 `vtsuite-protocol`、`vtsuite-testcase` 等可以沿用独立功能包，在 `vtsuite-all/cordis.patch.yml` 增加插件行，不需要改变综合库服务。

当前 0.3.0 使用常驻 SharedSidebar、原生 Workspace 多会话和正式型号上下文；上面的 0.2.0 客户端段落保留为历史。当前设计见 [型号工作区整合](model-workspace.md)。ProjectService 复用同一 CatalogService，目录初始化与登记串行执行；没有第二套数据库。
