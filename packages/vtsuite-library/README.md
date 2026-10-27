# VTSuite Library / 综合库

Host 功能插件，提供本地型号、文件和目录登记，按需搜索、读取、定位和打开工具。
通常通过 `@vtsuite/all` Bundle 安装。本包也可作为独立 Cordis 插件加载。

依赖 DSH `0.2.1-rc.3` 原生 Tool Registry 与 native-command。
配置项：`catalogPath`（独立登记 JSON 的绝对路径）、`maxEntries`、`maxDepth`、`timeoutMs`。
默认值与行为见仓库 docs/library-mvp.md。
