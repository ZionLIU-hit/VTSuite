# VTSuite 遥控 UI、交互与通信接口迁移核对

2026-11-01 工作台整理：VTSuite各列表/普通操作统一14px、辅助信息13px、表单15px，使用共享字体层级，原生DSH对话不加覆盖。型号页删除资料概况与逐来源BIN工作集/复制导入按钮；刷新贴近工程资源标题，BIN导入及事件导出集中到型号设置，原有审核/资源边界保留。固件名称采用更长的只读框，变量搜索紧接变量/符号标题并扩展宽度。定向39项回归及typecheck通过，实机证据见本轮交付记录。

2026-11-01 视觉密度补改：移除协议树的名称/编号表头；编辑器表单正文与控件 15px、字段表 14px，双列表单限制整体展开宽度、收紧中间留白；固件栏按钮紧邻信息组。内存页删除重复 ZLQ 包参数区，预览/生成不再从最近输入传 headerParameters，由 Native 使用已保存协议的显式 initial_value。统一面板、无障碍名称和插件说明为“事件记录”。相关定向测试 39/39、typecheck 通过；最终实机截图和包身份放在本轮离线交付目录。

最终 UI 以用户 2026-11-01 最新指示为准：删除参数表上方整组查找控件与 Ctrl+F 触发；删除基本信息/包格式展开按钮，两列始终显示，保留分页加载、表内滚动和上下区域拖动。首次进入编辑器清理旧的隐藏字段筛选。下文 candidate04 的快捷查找末行记录是当时版本的实操证据，不能解读为最终版仍有查找入口。最新 UI 补改通过 typecheck、31 项定向编辑器/资源测试；最终安装版截图与包身份见外置交付报告。

## 核对范围与当前阶段

| 项目 | 固定值 |
| --- | --- |
| 仓库 | ZionLIU-hit/VTSuite |
| 用户固定基线 | `ecdaabeffbb2698210f5e836ad7619748d3166d7` |
| worktree 起点 | `ecdaabeffbb2698210f5e836ad7619748d3166d7`，继承前轮未推送 API/Tools 本地提交；起始 HEAD 为 `bc2a6e41b0452ff7cc22c39ccca44dbf04907044` |
| 参考仓库/提交 | ZionLIU-hit/Vibe-Testing，固定参考 `6e048dd6351e7c01ceadb95cf267a727801713e2` |
| 参考目录 | `Software/VTController_1.1`，只读静态核对 |
| 开发分支 | `codex/feature/vtsuite-ui-transport-migration` |
| worktree | `D:\Data\AIFile\codexWorkTree\VTSuite-ui-transport-migration-20261031` |

参考 Vibe-Testing 工作区含有用户未提交改动。本次通过 `git show <固定SHA>:<path>` 读取固定对象，没有切换、检出或修改该工作区。实现与测试均限于 VTSuite worktree。

以下矩阵分别记录源码、构建/测试、隔离安装和 Windows 操作证据。**候选包的隔离安装不等于最终发布包验收**；源代码或 API 测试通过也不替代窗口实操。

截至本报告更新，主代理已在独立 DSH Desktop Profile 安装候选 `0.5.0 candidate04` 并扩展实机验收。候选安装下载依赖数为 `0`。用户日常 DSH Profile 未更新。candidate04 的 UI 复核仍在进行，不能视为完整 UI 通过，也不是最终归档包；最终源码/安装包 SHA 尚未确定。

隔离 Profile：`DSH_HOME=D:/Data/AIFile/VTSuite-validation/runtime-20261028/desktop-home`，Profile `desktop`。该路径为独立验收环境，不引用用户日常型号资料或 Profile。

## 逐项四层验收矩阵

| 验收项 | 源码核对 | 构建/测试 | 隔离安装 | Windows 实际操作 |
| --- | --- | --- | --- | --- |
| DSH 插件加载与测试型号 | Bundle 继续提供综合库和遥控插件；最终加载链仍须在封版 Bundle 复核 | candidate04 全量 Node 与 Release CTest 已通过；最终 Bundle 冷启动待验 | `0.5.0 candidate04` 已安装至上述隔离 Profile，安装过程下载 `0` 项 | 隔离 Desktop 中已创建验收型号 `TRN-050`，有四个默认目录和 Native Workspace；日常 Profile 未更新 |
| SharedSidebar、型号/DSH/遥控切换、第二列宽度和滚动状态 | 继承基线的 SharedSidebar 与面板实现；本轮实机未覆盖全部切换行为 | 目前没有本轮 50 次切换、窄窗和栏宽稳定专项证据 | candidate04 已安装 | 待实测：页面来回切换、侧栏生命周期、宽度/折叠状态、滚动与窄窗口 |
| 型号库资源树及协议/BIN 菜单边界 | 继承基线已有资源类型边界；用户要求移除的左资源管理器文件名行已由 Moon1 从源码移除 | 相关 26 项测试及 `pnpm typecheck` 通过；树的鼠标、多选、右键仍需实操 | candidate04 安装显示不作为该最新源码改动的最终包复核；待最终包安装核对 | 文件名行移除后的最终包显示待复核；树展开、多选、右键动作、协议/BIN 菜单隔离及滚动恢复仍待实测 |
| 型号设置和遥控快捷入口的通信接口对话框 | 两个入口接入同一型号库通信配置服务 | `migration-communication-settings` 5/5；`migration-transport-profile` 1/1 | candidate04 已安装 | 已分别点击“型号设置 → 通信接口”和 TC 快捷入口，确认打开同一配置对话框；截图见下方清单 |
| 型号级通信配置持久化 | Host 将配置存入型号根 `.vtsuite/communications.json`；Native 请求读取 Host 提供的型号配置 | Store、Host/Runtime loopback 测试通过；Native 重启读取型号配置通过 | candidate04 已安装 | 已保存配置到验收型号根下的 `.vtsuite/communications.json`；检查文件不含 `maxDatagramBytes` 或 `allowReal`。DSH 冷启动后的恢复仍待验 |
| Hex / ASCII 前缀设置与封装 | Hex、ASCII 输入由 Host 校验，Native 按完整前缀替换后再计算封装长度与校验 | `AA77`、ASCII `ABK9999`、完整报文不重复封装的 Host→Native loopback golden E2E 通过 | candidate04 已安装 | 已保存标准 loopback `127.0.0.1:56196` 与 Hex `AA77`，并实际操作 ASCII `ABK9999` ZLQ 路径。Receiver 记录两笔独立回环数据：32 字节 `AA77...`（TW2）与 35 字节 `ABK9999...`（ZLQ）；完整 wire 记录见 `.local/evidence/gui-loopback.json` |
| TW2 预览与生成 | 继续使用 Native Core 编码；UI 展示 Core 生成的预览字节 | `telecommand-native` 与真实 Host/Runtime 测试通过 | candidate04 已安装 | 已在 UI 预览 22 字节 TW2 指令并生成已登记的 22 字节 BIN。本报告附有归档的 ZLQ 实际预览图，不把它当作 TW2 截图 |
| 发令审核、授权绑定及发送结果 | Native 最终发送门校验审核请求、接口配置和字节；UDP 本机写成功不代表设备执行成功 | candidate04 Node 131/131、Release CTest 10/10；Runtime/loopback 测试通过 | candidate04 已安装 | 未审核请求被拒绝且接收端为零包；另一次过期审批返回 `APPROVAL_EXPIRED`，没有额外数据报。经有效人工审核后，Receiver 收到上表所述两笔受控 loopback 数据报。UI 显示本机 UDP 写入结果、设备执行状态未知；未向真实设备发送 |
| 公共事件导出 | 公共事件由 Runtime Event Store 提供；导出使用当前型号的 Data 目录 | Native `event_export` 已通过；candidate04 Node 131/131 和 Release CTest 10/10 | candidate04 已安装 | 已导出 `Data/TRN-050_事件记录_20261031_235231.jsonl`。10 条业务事件含两笔 `udpWritten`（32/35 字节）；`details.hex` 去空格后与 Receiver 两包逐字节一致，`deviceResult=UNKNOWN`。证据 `.local/evidence/gui-event-export.json`；取消与写入失败行为仍待专测 |
| 移除 `maxDatagramBytes` 业务配置 | UI、Tools、Store 不再提供该用户配置；Native 仍按 UDP 技术边界拒绝超限报文，不截断 | candidate04 Node 131/131；包含 65508 字节拒绝且零发送，配置迁移测试覆盖旧字段忽略 | candidate04 文件检查确认型号配置不含该字段 | 保存后的型号配置没有该字段；所有设置视图均无残留入口仍需最终目视复核 |
| ZLQ / CCSDS-PUS 协议编辑与解析 | Native Core 维护 `packetFormat`、字段角色、长度和 checksum；candidate03 暴露的解码业务行缺失/候选诊断污染已修复 | candidate04 Node 131/131、Release CTest 10/10；修复后的 Native 解码回归通过 | candidate04 已安装 | candidate04 UI 解码复核通过：四条业务行包含 `4660`，未出现其他候选的误诊断；见[固定解码截图](screenshots/migration/zlq-bin-decode-fixed.jpg)。协议字段编辑及重载仍需其他场景验证 |
| 1500 字段协议的末行定位、保存和放弃 | 编辑页支持快捷查找与局部字段保存；文档完整性用 `metadata.customMarker` / `libraryNote` 保持原值核验 | candidate04 Node 131/131；实际文件检查记录于 `.local/evidence/gui-long-protocol-save.json` | candidate04 已安装 | 已快捷查找并编辑第 1500 项备注为“迁移050末行保存恢复验证”，保存成功；磁盘仍有 1500 项、`customMarker=1499`、`libraryNote=完整字段保留`。另设临时值后放弃，UI 恢复已保存备注/值，见[末行编辑截图](screenshots/migration/long-editor-tail-saved.jpg) |
| 普通指令输入、最近值、HEX 预览 | 输入持久化与协议定义分离，编解码继续由 Native Core 完成 | candidate04 Node 131/131，包含最近输入与协议默认值隔离回归 | candidate04 已安装 | 已验证 TW2 预览/生成与 ZLQ loopback；重启 DSH 后最近输入恢复、参数变化后预览失效及所有 HEX 交互仍待验 |
| 内存修改与内存下卸 | 使用 Native 符号解析、内存算法和 BIN 产物；发送保持独立审核 | candidate04 Node 131/131、Release CTest 10/10；合成 SPARC-BE Native 解析/编码回归通过 | candidate04 已安装 | 已用 664 字节合成 SPARC-BE ELF 实操：UI 显示 SPARC/大端/已解析/1 符号；`counter`（地址 `0x20000000`，`uint32`）修改值 `0x12345678`，生成 27 字节 BIN。随后实际下卸 `counter` 只读 4 字节，预览 HEX `BDA3800000123BA55A000000000089AB200000000004AA052E`（25 字节），生成 1 BIN、未发送。搜索清空、预览/生成后 Ctrl+V 仍得到 `counter`。全程为合成 fixture，不代表真实 BM3883 固件验证 |
| BIN 工作集、解析和右键操作 | Native API 支持按需打开、读取、校验和解析；资源仍受型号 sourceId 限定 | candidate04 Node 131/131；解码修复后 Native Release CTest 10/10 | candidate04 已安装 | candidate04 固定截图 `zlq-bin-decode-fixed.jpg` 的解码复核 PASS：显示四条业务行，包含 `4660`，无候选误诊断。文件/目录工作集、刷新/移除、右键目标与语义、多候选/失败状态仍待完整实操 |
| 长表、窄窗口、主题与布局 | 当前 UI 源码含左右工作区和表格布局实现；截图仅证明具体页面/视口 | candidate04 Node 131/131；未覆盖完整主题/DPI/反复缩放组合 | candidate04 已安装 | 已有窄窗口 ZLQ 预览、成功 toast、SPARC 内存写截图；全窗口 1280px、DPI、浅深主题、超长字段内部滚动和第二列稳定仍待实测 |
| 重启恢复 | Runtime 按型号根加载通信配置；输入值独立于协议 JSON | Native/Host Runtime 重启路径有定向测试 | candidate04 已安装 | DSH 冷退出/重启后检查插件、型号、通信配置和最近输入尚未完成 |
| 原有日常 DSH 数据保留 | 安装目标使用独立 Profile，不以验收型号替换日常 Catalog 或会话 | preservation 检查只读逐字节比较 | candidate04 仅安装在隔离 Profile；日常 Profile 未升级 | 日常 Profile 配置与 catalog 逐字节相同；43 个原会话仍在且长度不变。核验记录 `.local/evidence/preservation-after.json` |
| 最终 Release/Bundle 交付 | 最终源码核对、版本、依赖清单和离线包哈希由主代理收口 | candidate04 Node 全量 **131/131**，clean Release CTest **10/10**；日志见下文 | `candidate04` 已隔离安装，下载 `0`；最终归档包尚未封版 | 最终包冷安装、加载路径、最终版本与 SHA 待验；日常 Profile 保持未更新 |

## 隔离 Desktop 实机记录

验收过程使用新建的隔离 Profile 与验收型号 `TRN-050`，没有覆盖用户日常 DSH 配置、会话、插件或资料。通信配置存于该验收型号主目录的 `.vtsuite/communications.json`，没有把 Profile 权限写入型号文件。

截至 candidate04 当前记录的界面/通信路径：

1. 分别从“型号设置 → 通信接口”和 TC 快捷入口打开配置，确认两处进入同一通信对话框。
2. 保存 `AA77` loopback 标准接口，以及 ASCII `ABK9999` 配置；验收型号根的 JSON 文件不含 `maxDatagramBytes` 和 `allowReal`。
3. 更新接口配置后，旧预览被 UI 判为失效。
4. 预览并生成 22 字节 TW2 BIN，生成文件立即登记。
5. TW2 用 Hex `AA77` 在 loopback Receiver 收到 32 字节数据报；ZLQ 用 ASCII `ABK9999` 收到 35 字节数据报，原始 wire 为 `.local/evidence/gui-loopback.json` 中的两条记录。
6. 未审核请求被拒绝且 Receiver 收到零包；过期审批返回 `APPROVAL_EXPIRED`，没有增加数据报。通过有效人工审核的发送才到达 loopback Receiver。
7. UI 明确显示本机 UDP 写入状态、设备执行结果未知。上述记录证明本机 UDP 数据报到达受控 loopback Receiver，不证明任何真实设备执行。
8. 使用 664 字节合成 SPARC-BE ELF 通过窄窗口 UI 将 `counter`（地址 `0x20000000`、`uint32`）修改为 `0x12345678` 并生成 27 字节 BIN。该合成 fixture 不代表真实 BM3883 固件。
9. 从 UI 清空搜索文本后执行预览/生成，再用 Ctrl+V 实际粘贴出 `counter`，证明搜索操作没有覆盖剪贴板；回执 `.local/evidence/gui-clipboard-preserved.json`。
10. 在同一合成固件中选择 `counter` 只读 4 字节；UI 预览 `BDA3800000123BA55A000000000089AB200000000004AA052E` 共 25 字节，生成 1 个 BIN 且 `sent:false`；截图见[SPARC-BE 内存下卸](screenshots/migration/sparc-memory-dump-final.jpg)。
11. 对 1500 字段协议使用快捷查找定位末行，改备注“迁移050末行保存恢复验证”并保存；实际文件记录 1500 字段、`customMarker=1499`、`libraryNote=完整字段保留`。再设临时值后放弃，UI 回到已保存值。记录见 `.local/evidence/gui-long-protocol-save.json`。
12. candidate04 固定 ZLQ BIN 解码页面显示四条业务行（含值 `4660`），没有其他协议候选的误诊断；见[固定后的 ZLQ BIN 解码](screenshots/migration/zlq-bin-decode-fixed.jpg)。
13. 已将当前型号 10 条业务事件导出为 `Data/TRN-050_事件记录_20261031_235231.jsonl`；两笔 `udpWritten` 详情中的 HEX 与 Receiver 收到的 32/35 字节 wire 去空格后逐字节相同，`deviceResult=UNKNOWN`。证据 `.local/evidence/gui-event-export.json`。
14. 安装后只读核对用户日常 Profile：配置和 catalog 与安装前逐字节一致；原有 43 个会话仍存在且长度未变化，见 `.local/evidence/preservation-after.json`。

以下 11 张实机截图已归档到 `docs/screenshots/migration/`；链接相对于本报告所在的 `docs/` 目录。

| 截图 | 记录内容 |
| --- | --- |
| [型号通信配置](screenshots/migration/model-communication.jpg) | 型号设置入口打开的通信接口对话框 |
| [ASCII 通信配置](screenshots/migration/model-communication-ascii.jpg) | ASCII `ABK9999` 配置 |
| [发送审核](screenshots/migration/send-review.jpg) | 发送前人工审核状态 |
| [TW2 loopback 结果](screenshots/migration/loopback-send-result.jpg) | 受控 TW2 loopback 收包和 UI 结果 |
| [ASCII ZLQ loopback 结果](screenshots/migration/ascii-zlq-send-result.jpg) | `ABK9999` ZLQ 受控 loopback 结果 |
| [窄窗口成功提示](screenshots/migration/success-toast-narrow.jpg) | 窄窗口 toast 状态 |
| [ZLQ 窄窗口预览](screenshots/migration/zlq-preview-narrow.jpg) | 实际 UI 预览页面 |
| [固定后的 ZLQ BIN 解码](screenshots/migration/zlq-bin-decode-fixed.jpg) | 四条业务行含 `4660`，无候选误诊断 |
| [SPARC-BE 内存修改](screenshots/migration/sparc-memory-write-narrow.jpg) | 合成 SPARC-BE 符号修改，生成 27 字节 BIN |
| [SPARC-BE 内存下卸](screenshots/migration/sparc-memory-dump-final.jpg) | `counter` 读 4 字节、25 字节预览、生成 BIN |
| [1500 字段协议末行保存](screenshots/migration/long-editor-tail-saved.jpg) | 快捷查找末行、修改备注并保存 |

candidate04 仍是验收候选，不代表最终源码/安装包；最终包未定版前不记录哈希。

## 固定 VTC 参考与实现差异

### 包格式和长度

固定参考 `CommandCore.h/.cpp` 分别保存 `generatorType` 与 `packetFormat`，格式值包括 `tw2` 与 `zlq`。`defaultCcsdsPusHeaderFields()`、按 bit offset 写字段、`validateCcsdsPusLayout()` 和编码分支共同生成 ZLQ。数据长度写入最终编码，checksum 按实际报文计算；不能由 React 页面重新拼报文。

`test_ccsds_workflow.cpp::lengthBoundaryRowsAndCompleteBytes` 为合成向量，覆盖 payload 0、1、32、782 和 783 字节；782 字节得到 800 字节包，783 字节得到 801 字节包，对应校验码 `8BF1` / `8C03`。它核验 `packet_data_length = expectedTotalLength - 7`、编码字节、checksum 与解码结果，不是 BM3883 或其他真实设备固件样本。

### 通信接口和前缀替换

固定参考 `PlatformEndpoint` 保存 `standardPrefix` 和 `standardPrefixEncoding`。`encodeStandardPrefix()` 按 Hex/ASCII 解析前缀，并由 Native 封装路径据此重算长度和校验。candidate04 UI loopback 实测中，Hex `AA77` 前缀的 TW2 报文收到 32 字节数据报，ASCII `ABK9999` 前缀的 ZLQ 报文收到 35 字节数据报。两份原始数据均记录在 `.local/evidence/gui-loopback.json`；这证明本机封装/接收，不证明设备执行。

### ELF 字节序

Native 增加的 `sparc_elf` 以合成 ELF32 Big Endian / DWARF2 fixture 验证解析与标量编码。它不是用户 BM3883 固件，也不作为真实型号样本兼容声明。真实 BM3883/SPARC OUT 文件验收仍待具备受控样本后另行完成。

### 工作流范围

本轮不迁移测试序列。参考目录中的序列编辑器、步骤延迟/判发逻辑和 `SequenceRunner` 不属于本轮 VTSuite 范围；单条协议字段内的“指令组合”能力仍需按其独立字段编辑工作流核对。

## 业务上限字段审计

删除的是用户可配置 `maxDatagramBytes`，不是 UDP 物理边界。旧配置字段会被忽略，Native 发送仍拒绝大于 65507 字节的最终数据报，且不得截断。相关旧 fixture 已清理：

| 文件 | 当前核对 |
| --- | --- |
| `tests/telecommand-native.test.ts` | 删除 1400/1300/65507 旧配置值；审批失效用合法接口端口变化验证；65508 字节用例保留并验证零发送 |
| `tests/tc-command-generation-defaults.test.ts` | 移除旧用户上限 fixture |
| `tests/events-destination-failures.test.ts` | 移除旧用户上限 fixture，保留事件目标故障断言 |

## 自动化证据

| 命令 / 测试集 | 结果 | 证据范围 |
| --- | --- | --- |
| `pnpm typecheck` | PASS（前一轮） | TypeScript 类型检查；不代表 candidate04 UI 实操通过 |
| `tests/migration-toast.test.ts` | 1/1 PASS | controller timer：成功提示自动关闭、切页清除、错误保留 |
| `tests/migration-communication-settings.test.ts` | 5/5 PASS | Store 型号隔离、迁移、文件优先、旧字段清理、CAS、审批 binding 和故障保留；Native adapter 为测试 mock |
| `tests/migration-transport-profile.test.ts` | 1/1 PASS | 真实 Host/Native Runtime loopback：型号根配置、Hex/ASCII 封装、旧授权失效和 Runtime 重启读回 |
| `tests/migration-zlq-api.test.ts` | 3/3 PASS | Bundle Runtime 真实 JSON-RPC：ZLQ 模板、协议创建、普通指令预览/生成/read/decode；缺少必填 `initial_value` 时拒绝且不生成 Artifact；memory write/dump 的头字段与 BIN read/decode。未物理发送 |
| `tests/telecommand-native.test.ts` | 19/19 PASS | Native API、最近输入、BIN、符号/内存、loopback 审核、重复请求、65508 超限拒绝及事件原始字节 |
| `tests/telecommand-tools.test.ts` + `tests/tc-agent-workflows.test.ts` | 14/14 PASS | 25 个遥控 Agent Tools 与 11 个型号库 Tools；覆盖上下文隔离、名称消歧、协议审批、固件范围、内存产物与发送拒绝 |
| CTest 定向 `memory_symbols/send_gate/ccsds_workflow/sparc_elf` | 4/4 PASS | 当前已运行的 Native 定向目标；SPARC 证据是合成 ELF fixture |
| candidate04 Node 全量 `.local/evidence/node-all-candidate4.log` | **131/131 PASS** | 当前候选完整 Node 测试结果；包含新增 UI/Runtime 集成用例 |
| clean Release CTest `.local/evidence/ctest-decoder-fix-all.log` | **10/10 PASS** | 当前完整 Native CTest；包含解码修复后的回归 |

## 尚未完成的验收

封版前按用户最新截图补改：直接删除左资源管理器的协议文件名/脏标记行，顶部当前协议库仍保留；编辑标题只保留指令名称和保存状态，删除 ID/库文件名辅助行、TW2/ZLQ 副标题与格式摘要。基本信息固定 90px 标签列、常用控件最大 420px；包格式固定 112px 标签列、控件最大 220px，两列保留内部间隔。此补改的编辑/资源定向测试 31/31、typecheck 与 diff check 通过；最终安装后的目视证据记录在外置交付报告，不能由这些测试代替。

- 协议资源树、右键菜单、多选和中央页面/侧栏状态的完整 UI 对照。
- 协议编辑其余字段增删/复制/排序、外部版本冲突；1500 字段末行保存和放弃已实测通过。
- 普通输入重启恢复、ZLQ 编辑重载、不同型号输入隔离的 Desktop UI 流程。
- 内存下卸多符号操作、固件/符号/操作表多选及变量名/地址单元格复制内容差异仍待验；`counter` 单符号读 4 字节生成已实测，剪贴板保持已实测。
- BIN 工作集、右键设置、多候选和失败状态 UI 流程；candidate04 唯一解码业务行已复核通过。
- 事件导出的取消与失败行为，以及不同筛选条件下的完整结果范围仍待实测；当前型号一次完整导出已通过。
- 1280px 左右全窗口窄窗、DPI、浅/深主题、固定表头和列滚动的完整实机检查（已有窄窗口截图只覆盖特定页面）。
- DSH 冷启动与退出后 Runtime 生命周期，Profile 完整恢复。
- 最终源代码/Bundle 一致性核对、最终包安装路径与哈希、冷安装 smoke。候选04日常 Profile 的配置、catalog 和 43 个会话保留核对及 11 张截图归档已完成；最终 SHA 以外置交付验证 JSON 为准，本报告不预填或推测。

VTSuite 使用自有 Native Runtime、TC Core、Catalog 和 JSON-RPC；VTC 仓库仅为固定源码行为参考。最终源代码中不得引入旧 VTC/VTP/VTM 可执行文件、IPC 服务地址、数据库目录或跨仓库构建依赖，且须在最终 Bundle 上复核。隔离候选包实机通过不替代最终包冷安装验证。
