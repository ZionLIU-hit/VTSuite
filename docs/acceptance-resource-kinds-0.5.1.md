# 0.5.1 资料用途修复验收

基线：`6e8f8f7007dcc2d5ca620ece1cb85c66d6d3a30b`。实现提交：`79585dc64a1c64ba261798a276fe66a73fdb63e2`。

已确认旧问题是列表扫描所有登记来源中的 JSON/XML，并非启动时解析全部 JSON。修复将用途检查放到 Catalog → Host scope → Native ResourceScope 的正式链路；不是仅在选择器隐藏普通文件。

| 验证 | 结果 |
| --- | --- |
| TypeScript 类型检查 | PASS |
| Node 测试 `node --import tsx --test --test-concurrency=2 tests/*.test.ts` | 135 PASS，0 FAIL，0 SKIP |
| Release CTest | 10 PASS，0 FAIL |
| 专项目的登记、旧 Catalog 不改写、后端隔离、重复路径去重 | PASS，包含在上述 135 项中 |
| 缓存协议用途变更及待发送请求重新检查 | PASS；拒绝错误用途，不产生物理 UDP 写入事件 |
| DSH Desktop 0.2.1-rc.3 实际页面 | PASS，隔离 Profile 安装最终代码的 0.5.1 Bundle |
| 页面修改既有协议目录用途 | PASS，来源 ID 和路径不变，读取 Catalog 确认保存 |
| 普通 JSON、TM JSON 与目录/文件重叠登记 | PASS，列表只显示两份 TC 协议，每份一次 |
| 选择已登记协议后实际解析 | PASS，恢复四条真实测试指令及分类 |
| ZIP 解压、空存储 `--offline` 安装 | PASS，无下载，安装一个 Bundle |
| 解压安装包内 Runtime，移除开发工具 PATH 后握手/健康/版本/安全停止 | PASS，1 项 |

编译使用 MinGW GCC 13.1.0、Qt 6.11.1、libdwarf 2.3.3，Release；包中包含 Qt Core/Network/Sql 和 SQLite 驱动，Runtime 不依赖 QtWidgets。测试没有向真实设备发送。

实际截图保存在本地验收资料中：资料用途编辑、仅 TC 选择器、成功加载协议。测试使用隔离型号；普通 JSON/TM 测试样例通过 CatalogService 登记，专用目录用途通过真实页面保存。

首次全并发回归遇到一项 Runtime 父进程退出等待超时；降低并发至 2 后全量 135 项通过。未把此时间波动改为产品逻辑或增加无关重试。

边界：遥测协议仅完成登记用途，不新增 TM Core；专用 TC 目录中的 JSON/XML 仍按该目录声明处理，混合目录应逐文件登记。旧无用途资料保持未分类，用户需显式设置用途。空存储离线安装与包内 Runtime 测试已完成，断网冷启动/凭据失效测试及独立干净 Windows 系统测试未在本轮执行。

升级与回退：先正常退出 DSH，保留 Profile、catalog、会话与 Runtime 状态备份，使用正式 DSH 插件命令仅替换 `@vtsuite/all`。不删除数据；旧版本 Bundle 可重新安装回退。不要将隔离验收 Catalog 替换为日常 Catalog。
