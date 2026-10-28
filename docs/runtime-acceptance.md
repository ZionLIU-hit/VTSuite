# VTSuite 0.4.0 Runtime / TC 阶段验收

本次基线为 `47f23d5a936f95f95df7e650bbc6ba0d085191e7`，VTC 来源为 `293db5c50d8fbe98d73911e1f56af7cb407313e4`。仅在独立功能分支开发；不合并 main，不修改旧 VTP/VTC/VTM。M0–M6 已完成本地阶段提交。M7 的本机安装和 Host 生命周期已验证，但严格总验收尚未全部通过。

## 总结论

| 项目 | 结论 | 实际证据与边界 |
| --- | --- | --- |
| Runtime | PASS | 真正 Release EXE、认证本地 IPC、单 Profile 防重复、不同 Profile 隔离、依赖工厂、父进程退出和 DSH 官方 appExit 保存退出通过 |
| TC Core | PASS | 迁移审计后的 C++；真实 TW2 400 个定义、400 个预览/反解与固定来源一致；普通/枚举/位域/长度/校验、ARM ELF、变量/地址内存操作与 BIN 专项通过 |
| API | PASS | 正式 JSON-RPC 2.0 与共享 Host Adapter；模型资源边界、Junction、乐观版本、超时/取消、审批绑定、持久化去重专项通过 |
| Agent Tools | PASS | 原 11 个保留，新增 20 个正式定义全部执行测试；真实 DSH LLM 会话实际调用 runtime_status 和 protocol_list |
| 公共事件 | PASS | SQLite 分型号、分页/游标/增量/筛选/导出、实际崩溃恢复；UI 和 API 共用事件存储，UDP 结果明确设备 UNKNOWN |
| 遥控 UI | PASS（Web/Native 调用链） | 实际 DSH 前端操作、双主题、1280×720/1920×1080、500 字段局部保存、50 次切换、BIN 反解、人工 loopback 发令、事件拖动与原生 Conversation 通过 |
| DSH 集成 | PASS | 最终 TGZ 已在独立 Electron 离线更新并重启；原生目录选择器、型号/工作区/会话恢复、实际编码/BIN 生成与取消、原生 Agent 工具通信和菜单退出保存均通过；附真实窗口截图 |
| 离线 Bundle | FAIL（剩余干净 Windows 验收） | TGZ 已在独立 DSH_HOME + 空 pnpm store 通过离线安装，下载 0 个包，安装后真实 EXE 就绪；尚无独立干净 Windows 系统环境，不能把本机去除开发 PATH 的验证等同于干净 OS |

这里 FAIL 表示总验收尚缺证据，不表示用 JS 假服务替代 Native。尚未更新日常 Desktop，也未进行真实设备发令。未达到 M7 全部要求前保留本地阶段，暂不推送功能分支。

## 实际测试

- `pnpm install --offline --frozen-lockfile`：通过，锁文件无重解析。
- `pnpm typecheck`：通过。
- `pnpm test`：47 通过、0 失败、0 跳过；包括原综合库回归、Native IPC、Native TC、安全/事件、正式工具与父进程退出。
- 全新 `.local/native-release`：MinGW GCC 13.1.0、Qt 6.11.1、CMake 3.30.5、Ninja；CTest 5/5 通过。CommandDecoder 8/0/0；BlockTemplateImport 10/0/0，使用真实 TW2；MemorySymbols 11/0/2，缺少两项可选外部实机固件输入。
- `compare-vtc-core.mjs`：400 定义、400 成功预览及反解对象一致，83 条导入警告一致。参考 EXE 是固定来源算法的独立无窗口测试入口，未启动旧 VTC 程序。
- UI 生成参数 42：`16 01 C0 00 00 03 00 01 2A 2B`。本机 UDP 接收端仅收到一条同样 10 字节报文；原生事件依次记录请求/人工授权/本机已写入。重复请求和重启去重由专项测试验证。
- 发送失败状态机使用 Native 传输函数注入失败，验证真实 SQLite 和结果；不冒充 Windows 网络栈故障或设备回执。
- 官方 `appExit` 正常关闭后 `cleanShutdown: true`；Host 独立异常退出时父进程监视安全结束也通过。任务执行器强制结束整棵进程树的情况属于异常退出，恢复记录明确告警，不自动重发。
- 实际 DSH 安装包组合：仅综合库时状态 STOPPED；无遥控 UI 的两个测试消费者共享一个真实 TC；释放第一个仍 READY，释放最后一个 STOPPED；显式禁用 TC 时请求被拒绝，综合库仍可读取。
- 最终 ZIP 已实际解压，通过包内安装脚本安装到独立 Profile，真实 Runtime 0.4.0 健康检查通过；包内卸载脚本执行后 Profile patch 字节及 Runtime UUID 保留。ZIP 安装使用 DSH 自带 pnpm 的配置 store，另一次 TGZ 安装单独使用空 store 验证下载 0。
- BIN 目录列表在 Windows ACL 禁止读取 payload 后仍可列元数据，verify 则失败；测试恢复 ACL。刷新不读取全量 payload 或逐文件计算 SHA。
- 500 字段协议搜索/修改第 500 字段，磁盘仍完整保留 500 字段。1280×720 表内滚动，操作栏留在窗口内；50 次模式切换侧栏数量 1、宽度 279px。
- 最终 Electron 原生会话实际执行 runtime_status/bin_list，读取到 UI 刚生成的 10 字节 BIN（1 条、payloadsRead=0）和同一型号 ID；取消待审核请求后的事件为 CANCELLED，接收端没有新增 UDP。
- 实际原生 Runtime 的 DLL 来源均在 Bundle 或 Windows 系统目录内；Qt/MinGW/SQLite 驱动没有从 Qt SDK 或开发 worktree 加载。
- 原生窗口深色/浅色以及同一深色主题下的 DSH/遥控页面已截图验证。
- 原生窗口检查 1282×821 与实际最大化 2670×1152；1920×1080 的固定尺寸由浏览器前端另行验证。
- 协议报文格式修改保存并重新编码生效；XML 导出准确写入已登记目录的子目录；公共事件拖动后高度从 200px 变为 283px。

## 与旧 VTC 的能力对照

| 能力 | VTSuite 本轮实现 | 验证 |
| --- | --- | --- |
| XML / JSON / TW2 | 原 ProtocolImport/Service 与 io 适配器，明确警告与转换保存 | TW2 全对象对照，XML/JSON 创建/导出/重载 |
| 指令分类与字段 | Native 模板、分类 CRUD、指令 CRUD、字段局部更新与版本检查 | 1500 字段 Native 专项、500 字段实际 UI 保存 |
| 数值/枚举/位域/长度/校验 | 原编码器与反解器；UI 表格、字段详情、真实 HEX 映射 | 继承测试、TW2、Native 预览/反解 |
| 内存修改/下卸 | 原符号服务与物理指令生成；变量、数组、地址操作 | ARM ELF、数组修改、200000 字节下卸有序 4 条，不自动发送 |
| 固件/OUT | 综合库登记引用，进入内存页面按需解析 | 14KB ARM ELF 实际解析；两项外部固件未提供，不扩大结论 |
| BIN 工作集 | 元数据轻列表；按需读、verify、decode；移除不删文件 | 文件/目录、外部改动、重启、ACL 与元数据持久化 |
| BIN 导入/导出 | 原 VTCBIN01 解析与显式复制计划，受控产物与外部副本 | 原文件保留；每条物理文件独立；子目录导出实际验证 |
| UDP 与目标 | 标准/动态接口，保留 EB65 封装语义；真实接口默认禁用 | loopback 实际字节、超限拒绝、变化失效、去重及 Native 失败反馈 |
| Artifact | 原生成/读取/verify/readback/export/send 对接 | Native 集成及 Host 生成后登记到同一综合库 |
| 旧序列/VTP 兼容层 | 不迁移 | 源码依赖审计与结构排除 |
| TM/Test 编排/判读 | 不实现 | 仅通用能力注册与 runId/stepId 事件关联 |

## 证据位置

本机忽略目录 `.local/evidence/` 中保留：M7-all-tests-final.log、M7-ctest.log、M7-TW2-parity.json、M7-command_decoder.txt、M7-block_template_import.txt、M7-memory_symbols.txt、M7-native-imports.txt、M7-official-shutdown.json、M7-official-shutdown-state.json、M7-library-only.json、M7-consumer.json、M7-disabled.json、M7-offline-install.log、M7-final-reinstall.log、M7-zip-install.log、M7-zip-runtime.json、M7-zip-uninstall.log。

界面截图：M6-tc-dark-1280.jpg、M6-long-editor-1280.jpg、M6-tc-light-1280.jpg、M6-tc-light-1920.jpg、M6-dsh-light-1920.jpg、M6-native-agent.jpg、M6-plugins-chinese.jpg、M7-installed-workbench.jpg；另有 M6-switch50.json 和 M6-ui-udp.jsonl。M6/M7-installed-workbench 图片是浏览器客户端；另有真正 Electron 截图 M7-desktop-model-0.png、M7-desktop-dsh.png、M7-desktop-tc-light.png、M7-desktop-tc-max.png、M7-desktop-agent.png、M7-desktop-cancel.png、M7-desktop-tc-dark.png、M7-desktop-dsh-dark.png，以及对应 AX 和退出/安装日志。含本机路径与测试数据的证据不提交 Git。

## 待完成的人工/环境项目

1. 原生窗口验收已补齐：正常进入工作台后，通过正式目录选择器创建型号；应用菜单退出保存 cleanShutdown=true；离线更新最终 TGZ 并重启后，型号、四个目录和会话 5a40e37f 保留。未操作认证窗口，未复制日常凭据或改写日常 Profile。
2. 提供独立干净 Windows 环境，安装已有 DSH 后从最终 ZIP/TGZ 执行冷启动、本地功能、退出与重启。当前没有 Windows Sandbox 或可用虚拟机工具/镜像。
3. 补齐以上证据后再集中推送 `codex/feature/vtsuite-runtime-telecommand`，不合并 main。

## 已知功能边界

XML 历史导入结构不能保证原样写回，需确认转换或导出副本。VTCBIN01 导入首版限 64MiB，容器单次解码限 100 条/1MiB，超限明确拒绝。BIN verify 上限 512MiB，长读取/HEX 使用范围 API。DWARF 压缩关闭，与来源构建一致。没有真实设备发送、设备执行确认、测试序列或遥测判读。协议定义草稿在页面/型号切换间保留，关闭浏览器需显式处理未保存提醒；本轮不提供跨崩溃恢复未保存编辑草稿。

## 收口专项

新增真实 loopback 回归：6 个 65000 字节数据报全部实际收到；事件列表不再携带 HEX，按需 describe 和 JSONL 导出仍保留全部实际字节，重启后仍可查询。接口修改缺少 configuration 对象明确拒绝，避免误用参数后沿用默认目标。来源路径改到内容相同的文件时，旧协议缓存不能继续保存旧路径或沿用旧授权，必须重新打开；回归验证只修改新登记路径，旧文件不变。相关代码改变后全套 47 个 Node 测试通过，Native send_gate 专项再次通过。

原始 M6 UDP 接收日志保留完整运行记录：其中 10 字节的 UI 发令只有 1 条；另外 6 条 65000 字节记录来自一次端口参数写错的失败测试夹具，不来自 UI 重发。已修正夹具端口，并增加缺少 configuration 的拒绝测试；成功的大报文回归使用独立临时 loopback 端口。

最终原生确认：更新事件修复后的 TGZ 后，通过原生 BIN 页审核一次 10 字节 loopback 请求；独立接收端实际收到 `1601c000000301012a2c`。选中公共事件后按需读取详情，显示相同 HEX、bytesWritten=10、deviceResult=UNKNOWN。证据为 M7-desktop-final-udp.json、M7-desktop-final-event.png 和对应 AX 文本。此前取消的请求和生成 BIN 的工作集在更新重启后保留。
