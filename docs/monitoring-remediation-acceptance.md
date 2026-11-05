# 状态监视整改与验收

## 基线与隔离范围

- 开发起点：`3319f9e429658196b44fdef78d7da43cfe97be02`。
- VTM 对照：`ZionLIU-hit/Vibe-Testing` `3eb8d7281d5fea5df7a33faaf64b8d26c4e56004`，`Software/VTMonitor_pure_1.1/src/`。
- 修复分支：`codex/fix/vtsuite-state-monitor-remediation`。
- 独立 worktree：`VTSuite-monitor-remediation-20261104`。原开发 worktree、main 和日常安装不作为测试环境。
- 收尾核对：原 `codex/feature/vtsuite-state-monitor` 仍为 `3319f9e429658196b44fdef78d7da43cfe97be02` 且干净；main 仍为 `c0e20b118c79cb7732772cee4e7141311d3a4082` 且干净。没有合并、重置或覆盖这两个工作区。
- Moon 1 负责模型与 MonitoringService；Moon 2 负责工作台、资源器、事件与 Agent；Moon 3 负责编辑器、模板及 React 回归。共享遥测选择桥、构建、集成和最终验收由主任务负责。

判读内核、Codec、Store、SessionManager 与 TemplateStore 沿用固定参考，整改集中在新增适配层。产品不启动或依赖旧 VTM/VTC/VTP 程序。原版编辑器对照图来自一个测试专用参考窗口：仅编译固定 VTM 的编辑器/UI 源码，加载合成协议与准则，不创建设备连接，不进入产品发布包。

本轮消息未附 VTM 截图，不能将自行生成的参考窗口截图标成“用户提供截图”。工作台布局依据指定源码；同尺寸前后图的“前”是固定 VTSuite 基线，“后”是整改版本。

## 证据规则

下表在集成验收时逐项填写。未执行或未能取得对应证据的项目保留“未验收”，不以类型检查、原内核测试或少量 smoke 代替界面验收。JSDOM 的 dialog polyfill 仅用于真实 React DOM 事件回归，不作为窗口排版、系统 DPI 或 DSH 会话证明。

所有型号、协议、准则、事件和输入都是隔离目录中的合成数据；仅允许本机回环。测试不会调用遥控发令，也不连接设备。测试用 `scripts/qa/monitoring-seed.mjs` 是显式加载的独立验收 overlay，不随产品发布，不提供任意方法或代码执行入口。

## Round 2 实际 DSH 证据补充（2026-11-05）

本轮延续 `cd39ee27d92be094194f7d873bd8d09970ba6fe7`，固定开发基线仍为上文完整 SHA。最终提交 SHA、Release 目录、解压后测试与本机安装结果以交付目录中的 `delivery-result.json` 为准。关键截图、回归日志和审计断言已随仓库保存到 [round2](monitoring-acceptance/round2/results.json)，完整原始证据另交本地 ZIP。

- **原生文件流程**：100% 系统 Open 选取 A 的中文/空格文件→导入编辑→保存成功；A 中选择 B 的文件被拒绝。125% 系统 Save 可见、取消后忙碌状态恢复；选位置不提前创建文件，点击导出才写正式 JSON。拒绝覆盖已存在文件且前后字节相同；选择 B 目录被拒绝且目标未创建。模板按默认文件名通过系统 Save 导出，在150%通过系统 Open 重新导入并另名保存，原模板仍在。历史导出12行 JSONL、单一会话，从 SESSION_STARTED 到 SESSION_STOPPED，包含发生、恢复、暂停和恢复运行。见 [文件结果](monitoring-acceptance/round2/native-file-results.json)。
- **原生缩放**：使用隔离 Electron 的实际应用缩放参数并用只读 badge 测得 DPR=1、1.25、1.5；未把 CSS viewport 改小当作125%/150%。125%浅色和150%深色代表窗口逐项操作，主编辑器与各级弹窗底部按钮可见。150%的结束条件 `=2±0.3` 经正式“另存为”后重开不变，滚轮未改变0.3。测量 badge 仅在QA构建中存在，正式包不包含它。
- **各级弹窗**：开始/结束条件、判据、容差、高级设置的确认、取消、Escape、Ctrl+S隔离；RAW64遥测选择篮浏览返回；模板120项三列、搜索MANY_120、插入/取消；主编辑器未保存确认与另存为，均有实际 DSH 操作证据。原生125%发现模板右键菜单在详情关闭后残留，先补真实 Explorer React 失败回归，再修复；最终150%实机复验不再残留。见 [修复截图](monitoring-acceptance/round2/screenshots/native-150-context-fixed.png)。
- **Agent真实链路**：复用共享 NativeAgentPane 和实际 DSH AgentLoop，用127.0.0.1的合成模型产生 profiles→start/stop工具调用，官方“允许一次”后Native状态分别变RUNNING/STOPPED；拒绝不执行；协议变化和start-stop ABA后即使批准也拒绝过期请求。A待批时切B只见B草稿，官方cancel API撤回A后回A草稿完整恢复、待批/活动均0。原始plan中的FAIL对应预期STALE拒绝，独立验收断言标为通过，没有改写原始报告。见 [审批断言](monitoring-acceptance/round2/agent-acceptance-assertions.json)；外网LLM请求0。
- **事件长流与历史**：以下为真实 DSH **网页 UI**，不是原生文件窗口证据。追加新事件时follow=false首个可见事件ID保持，scrollTop 800→2240；重新启用follow后回到scrollTop=0。358条历史页1–3各100、末页58，下一页禁用、上一页回3成功。原生125%另有12条历史和系统保存完整链。
- **回归与边界**：WinForms owner缺程序集引用、保存失败整段命令占满弹窗、同名规则校验定位与审批start-stop ABA均有新增定向回归；同名规则位置由Native的规则/判据ID传递。QA首次模型响应、cancel报告数组及seed准备顺序曾出现fixture故障，已修复并保留原始失败记录，不算作产品失败或通过证据。A/B未发送草稿始终未提交给模型；测试专用指令只发往本机合成模型。判读内核等五个既有组件没有重写。

## 功能正确性

| 编号 | 验收项 | 状态 | 证据 |
|---|---|---|---|
| F01 | RAW 十进制 9007199254740993、UInt64 最大值及十六进制编辑往返 | 通过 | Node/React/Native 精确字符串；真实 DSH 先保存 hex，再改十进制及最大值，保存重开均原样显示 RAW |
| F02 | 七种计算：网页生成、序列化、校验、启动、合成数据判读 | 通过 | `monitoring-react-interactions` 用实际 React 输入、正式 Native RPC，七种方法逐一 PASSED；Native 输入快照族和 Double 结果分别校验 |
| F03 | 普通规则单条/批量切“仅记录变化”立即保存 | 通过 | 先有 Native save 失败证据；修复后 Node、React 和 DSH 单条/两条批量直接保存通过 |
| F04 | 停用的失效起止条件不阻止运行，草稿仍保留 | 通过 | 真实 Native RED/GREEN；DSH 条件弹窗保存 RAW 条件后停用，保存重开仍保留 |
| F05 | 删除含两规则分组，规则移到未分组；删除规则语义独立 | 通过 | React 点击删除含两规则的分组、Native 正式保存；DSH 操作后两条规则仍在。未分组按 VTM 直接列出规则 |
| F06 | 发生、恢复、已确认、历史待确认、多选确认 | 通过 | Native/Node 覆盖历史待确认；DSH 两准则产生4发生+4恢复，恢复不可选，4发生多选确认成功，已确认不可再选 |
| F07 | A 请求在途切 B，旧结果不改 B 的编辑器、选择、对话框及提示 | 部分通过；完整组合未验收 | Node 覆盖型号/资源/请求版本和遥测选择隔离；真实 DSH 延迟 A 返回不覆盖 B 编辑器草稿。所有弹窗与所有请求的笛卡尔组合未人工穷举 |
| F08 | 两准则并行，其他入口停止后活动列表及时更新 | 通过 | DSH 活动列表2项；用独立 QA API 停止其中一项后自动变1项，未点击刷新；`external-stop-live-list.txt` |
| F09 | RUNNING/PAUSED 所有编辑入口统一禁用/只读，后端守卫仍在 | 通过 | React 检查全部编辑控件、Controller mutation gate、Native 保存/删除守卫；DSH 运行/暂停截图和右键禁用 |

## 工作台、编辑器与模板

| 编号 | 验收项 | 状态 | 证据 |
|---|---|---|---|
| U01 | 活动列表、计数、准则/模板页签、搜索、紧凑工具栏、右键 | 通过 | DSH 常驻活动区+双库页签；删除常驻模板管理条目；工作台专项回归 |
| U02 | 暂停、恢复、停止、停止全部 | 通过 | DSH 逐项执行；停止全部有整型号确认，活动列表同步 |
| U03 | 总览/当前规则切换、协议校验、统计及点击行为 | 部分通过；全状态未验收 | DSH 总览、正常统计跨准则筛选；协议和详情由回归覆盖，未逐项截图所有状态 |
| U04 | 正常/通过、活动告警、本次待确认、无法判定、无更新提醒 | 部分通过；全部点击组合未验收 | DSH 正常4、告警4、待确认4、无样本无法判定2；阈值1秒实际触发无更新提醒1并打开V_A明细；正常/活动/提醒点击通过，其他点击组合未逐一验收 |
| U05 | 单个事件区、来源/摘要/值/类型、跨准则筛选、多选、跟随最新 | 通过（含长流与跟随） | 单事件区、跨准则、多选确认已有实际DSH证据；新增长流锚点保持，重新启用跟随后scrollTop=0。见round2锚点JSON与ui-checks。 |
| U06 | 清空显示范围一致，归档和审计保留，不替代确认 | 通过 | 按钮及确认明确“整型号全部准则”；清空后表为空，历史窗口仍有9条运行/发生/恢复/确认记录；Native archive 测试 |
| U07 | 导入/导出使用选择器与型号资源权限 | 通过（真实原生Open/Save） | 准则/模板系统Open→导入→编辑保存，准则/模板/历史系统Save→正式文件；取消、中文空格、默认名、拒绝覆盖、拒绝跨型号均已实测。目录被同ID重新登记时的保存目标变化由正式Catalog API回归覆盖。 |
| U08 | 无型号、无协议、无准则、已加载、运行、暂停、错误、加载中 | 通过 | 隔离 DSH 截图覆盖八种状态；错误及延迟由有限 QA overlay 注入，非真实网络/设备故障 |
| U09 | 编辑器、条件、判据、容差、高级设置各级确认/取消 | 通过（已列主要弹窗路径） | 125%开始条件→判据→高级/遥测浏览，150%结束条件→判据→容差→保存条件→另存为→重开；确认/取消、dirty close、Escape和Ctrl+S隔离；模板插入、详情及导入编辑已实际操作。全部输入值与布局组合未穷举。 |
| U10 | 记录变化可编辑数据有效期；计算判据没有计数增量 | 通过 | DSH 切记录变化后有效期5秒保存重开不变；React/规则操作过滤回归 |
| U11 | 枚举、增量比较符、组合容差摘要；分组真实折叠 | 通过 | Node 摘要完整性；DSH 150规则分组折叠后仅剩分组名，展开恢复 |
| U12 | 模板涉及遥测搜索、响应多列、预览高度 | 通过 | DSH 120项，搜索 MANY_120 仅1项；真实 computed grid 三列，视口内有界滚动；1024/1440窗口及 React CSS 回归 |
| U13 | 校验定位规则、判据、字段，并滚动可见 | 通过（React+Native+实际DSH）；全字段组合未穷举 | RED保存后错误停在rule-0；GREEN长列表NaN目标定位rule-last/判据/值字段并scroll，Native缺失遥测定位telemetry字段。DSH实际150规则先选首条再保存，跳回第150条、有效期输入可编辑/聚焦/可见；后台轮询不再清掉错误；修正为5秒后保存成功 |
| U14 | 普通保存、另存为、导入保存一致校验 | 通过（React+Native+原生界面） | 统一persistableProfile与Native validate；普通保存、模板保存/更新、导入后保存、150%另存为均已验证。 |
| U15 | 分方式草稿、选择篮、嵌套快捷键隔离、模板独立身份 | 通过（重点联动及草稿路径） | 分方式草稿自动回归；125%从条件判据浏览RAW64，选择篮确认返回原弹窗；嵌套快捷键隔离、模板导出再导入独立保存、取消保留父草稿均有实际DSH证据。 |
| U16 | 滚轮防误触、长名称、大量规则/模板遥测、滚动保持、防重复 | 通过（定向压力与交互） | 实际滚轮使数值失焦且0.3不变；150规则、120模板遥测、长名称；长事件流关闭跟随后锚点保持，防重复由React/Controller回归覆盖。 |
| U17 | 历史监视记录窗口及导出 | 通过（网页长分页+原生导出） | 网页358条历史四页：100/100/100/58，末页禁用、返回上一页正常；原生125%12条运行历史→系统Save→12行正式JSONL，包含发生/恢复/暂停/继续/停止，归档仍保留。 |

## Agent、视觉与交付

| 编号 | 验收项 | 状态 | 证据 |
|---|---|---|---|
| A01 | NativeAgentPane 展开/收起、同型号会话与其他插件一致 | 通过 | 从型号库写入未发送草稿，在监视NativeAgentPane读到同一草稿；开关收起/展开恢复 |
| A02 | 页面切换、收起面板、草稿恢复；切型号上下文隔离 | 通过（含审批在途型号切换） | A/B各自草稿；A待批时B无A审批；官方cancel撤回后回A完整恢复草稿、pending=0/active=0，无连接错误。初次QA fixture崩溃记录保留，修后C2真实链通过。 |
| A03 | 监视工具实际注册/调用，型号权限及状态变更授权 | 通过（实际SDK/官方审批/Native） | 真实AgentLoop与官方允许、拒绝、撤回；协议变化及同准则start-stop ABA批准后返回MONITOR_REQUEST_STALE且未执行；正式ToolRuntime型号权限回归通过。详见round2审批断言。 |
| V01 | 浅/深主题，同尺寸前后图，常用窗口尺寸 | 部分通过；全页面尺寸组合未验收 | 基线/整改1280×800同尺寸；1024×768、1440×900编辑器实测；浅/深常用工作台及编辑器，未穷举每个弹窗全部尺寸 |
| V02 | 100% / 125% / 150% 缩放 | 通过（原生应用缩放） | 100%/125%/150%实际Electron缩放，badge DPR=1/1.25/1.5；125%浅色1282×822、150%深色1280×768的编辑器/主要嵌套弹窗及文件流程已测；未更改Windows全局DPI，未把960×560 CSS预检算作缩放证据。 |
| D01 | TypeScript、Node、Native 全套及新增回归 | 通过；一项可选oracle跳过 | TypeScript通过；完整Node293项：292通过/0失败/1跳过；其中真实React18项含七计算正式Native链与Explorer右键回归；Native19/19。日志见round2。 |
| D02 | Release 包、解压 smoke、源码标识与提交一致 | 交付结果见伴随记录 | 使用既有Release打包脚本，源码完整SHA及sourceDirty、解压后11项smoke、本机安装与启动结果记录于交付目录delivery-result.json；不以开发目录运行代替发布目录证明。 |

最终提交完整 SHA、实际测试结果及截图索引在完成后补入本报告或伴随的验收结果文件。发布包仅包含运行所需组件和用户文档；参考程序、测试工具、合成录制及缓存单独存放在验收证据目录。

## 安装与运行

VTSuite 是 DSH 插件，运行包包含 Native EXE、Qt/MinGW/Python运行库、资源和插件；GUI通过已安装的 DSH 0.2.1-rc.3 提供，不需要 IDE 或编译器。`vtsuite-runtime.exe` 是后台组件，用户应通过 `Start-VTSuite.ps1` 或本机验收启动器进入界面。

本机整改验收实例使用独立 `monitoring-after` Profile 与独立数据目录，仅含合成型号和合成协议；未覆盖日常安装。通用ZIP提供 `Install-VTSuite.ps1`、`Start-VTSuite.ps1`、`Uninstall-VTSuite.ps1`。完整SHA、安装路径、测试日志、所有辅助截图真实尺寸和未验收项随独立验收证据包交付。

## 同尺寸前后图

以下三组图片均为 1280×800 像素、相同 CSS 视口、100% 浏览器缩放。只作本轮实际已观察布局的对照，不代表所有弹窗/缩放组合均通过。验收原始截图不重绘、不裁剪；部分较早辅助截图实际是1280×720，伴随的 `screenshot-index.json` 写出真实尺寸，不能拿它们充当同尺寸对照。

| 页面 | 固定基线 | 整改版本 |
|---|---|---|
| 浅色工作台 | ![基线浅色](monitoring-acceptance/screenshots/before-workspace-light-1280x800.jpg) | ![整改浅色](monitoring-acceptance/screenshots/after-workspace-light-1280x800.jpg) |
| 深色工作台 | ![基线深色](monitoring-acceptance/screenshots/before-workspace-dark-1280x800.jpg) | ![整改深色](monitoring-acceptance/screenshots/after-workspace-dark-1280x800.jpg) |
| 浅色编辑器 | ![基线编辑器](monitoring-acceptance/screenshots/before-editor-light-1280x800.jpg) | ![整改编辑器](monitoring-acceptance/screenshots/after-editor-light-1280x800.jpg) |

模板多列预览：

![120项模板遥测](monitoring-acceptance/screenshots/after-template-120-fixed-1280x800.jpg)

固定VTM源码参考编辑器（1022×830，未作为同尺寸对比）：

![VTM参考](monitoring-acceptance/screenshots/vtm-reference-editor.jpg)

## 回归证据与复现边界

- RAW RED：`.local/moon1-red2.log`；记录变化正式保存 RED：`.local/moon1-recordchanges-red.log`。
- 七计算和未启用条件 RED：`.local/main-valid-native-red.log`；类型快照 RED：`.local/moon1-snapshot-types-red.log`、`.local/moon1-unbound-legacy-red.log`。
- 遥测选择跨型号 RED/GREEN：`.local/main-red-selection.log`、`.local/main-green-selection.log`。
- 完整 Node 日志、TypeScript 日志、Native CTest 日志和实际 DSH 工具结果随验收证据包交付；不把测试fixture错误计为业务RED。
- 部分测试用合成协议及本机回环UDP，未建立设备连接、未发送实际遥控；A/B用户草稿未发送给LLM，Agent测试专用指令只交给本机合成模型。
- `MonitoringRuntime`、`MonitoringProfileCodec`、`MonitoringProfileStore`、`MonitoringSessionManager` 和 `MonitoringTemplateStore` 未作产品改写；新增 Native 测试链接既有实现。
- “部分通过/未验收”是明确的交付边界。本报告不宣布完整1:1迁移或用户最终视觉验收已完成。
