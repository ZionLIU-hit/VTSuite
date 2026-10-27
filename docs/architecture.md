# 架构

VTSuite 是独立的 pnpm workspace，旧 VTP、VTC、VTM 仅提供未来领域背景，本项目不复制或依赖三端源码、运行进程及数据。

```text
packages/vtsuite-all       DSH Bundle，声明 cordis.patch.yml
  plugins/library         构建时放入的完整 Library 运行文件
packages/vtsuite-library
  src/catalog             JSON 型号与来源登记
  src/search              按需遍历、稳定 resourceId、真实路径校验
  src/readers             文本解码、受限文档解析 Worker
  src/native              DSH 原生文件关联与 Explorer 定位
  src/tools               参数描述、业务映射和结构化结果
scripts                   构建、打包和 Windows 安装入口
tests                     真实格式文件生成及业务/注册表测试
docs                      安装、行为、工具和验收说明
```

Bundle 以官方 `dsh.bundle.patch` 声明补丁。补丁中的相对插件路径由 DSH 相对于已安装 Bundle 解析。Library 和文档解析依赖经过 esbuild 打包，Bundle 不包含 `workspace:` 依赖或指向源码的链接；仅 DSH/Cordis 原生接口由 Host 提供。Library 同时有自己的独立包清单和构建入口。

`CatalogService` 管登记；`ResourceResolver` 统一校验所有读取、定位和打开目标；`ResourceSearchService` 管按需搜索；`ResourceReaderService` 处理分段读取；`NativeFileService` 使用 DSH 的原生 API。工具层不拼接 shell 命令。将来 UI 或可选 MCP 可以复用服务，当前无需独立服务进程。

所有工具通过 `ctx.tools.register(defineTool(...))` 注册到全局，普通 Agent 对话无需打开任何综合库页面。Cordis 跟随插件生命周期回收注册效果。目录资源 ID 使用 `sourceId + 规范相对路径` 的可逆编码，不建立文件正文缓存。每次操作重新取得登记和当前磁盘状态。

文件名搜索与正文提取是两个独立操作。没有全文索引、语义索引、后台监听或自动版本管理。

本期交付 Host 工具插件。当前 DSH 有独立的客户端模块和 UI 插件体系，但综合库管理页面属于可选项，本版未实现；没有修改 DSH 全局页面、Logo、CSS 或核心代码。可用原生 Agent 工具执行全部管理操作。

后续 `vtsuite-protocol`、`vtsuite-testcase` 等可以沿用独立功能包，在 `vtsuite-all/cordis.patch.yml` 增加插件行，不需要改变综合库服务。
