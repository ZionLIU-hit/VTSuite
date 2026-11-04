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
| U05 | 单个事件区、来源/摘要/值/类型、跨准则筛选、多选、跟随最新 | 部分通过；长流滚动保持未验收 | DSH 一个表、跨准则4事件、多选确认、值0/2；跟随开关存在。未用长时间事件流验收滚动保持 |
| U06 | 清空显示范围一致，归档和审计保留，不替代确认 | 通过 | 按钮及确认明确“整型号全部准则”；清空后表为空，历史窗口仍有9条运行/发生/恢复/确认记录；Native archive 测试 |
| U07 | 导入/导出使用选择器与型号资源权限 | 部分通过；原生对话框完整流程未验收 | 已接入 LibraryUiHost 文件选择和型号受限保存选择；静态/服务权限校验通过。当前 CUA 未能观察 WinForms 公共文件窗口，未完成真实选文件/保存验收，不能宣称可用性已通过 |
| U08 | 无型号、无协议、无准则、已加载、运行、暂停、错误、加载中 | 通过 | 隔离 DSH 截图覆盖八种状态；错误及延迟由有限 QA overlay 注入，非真实网络/设备故障 |
| U09 | 编辑器、条件、判据、容差、高级设置各级确认/取消 | 部分通过；完整组合未验收 | DSH 开始条件→判据→高级设置与浏览返回；容差绝对0.1确认后百分比3取消，主判据仍为=2±0.1；结束条件等全部布局/确认组合未逐项实机验收 |
| U10 | 记录变化可编辑数据有效期；计算判据没有计数增量 | 通过 | DSH 切记录变化后有效期5秒保存重开不变；React/规则操作过滤回归 |
| U11 | 枚举、增量比较符、组合容差摘要；分组真实折叠 | 通过 | Node 摘要完整性；DSH 150规则分组折叠后仅剩分组名，展开恢复 |
| U12 | 模板涉及遥测搜索、响应多列、预览高度 | 通过 | DSH 120项，搜索 MANY_120 仅1项；真实 computed grid 三列，视口内有界滚动；1024/1440窗口及 React CSS 回归 |
| U13 | 校验定位规则、判据、字段，并滚动可见 | 通过（React+Native+实际DSH）；全字段组合未穷举 | RED保存后错误停在rule-0；GREEN长列表NaN目标定位rule-last/判据/值字段并scroll，Native缺失遥测定位telemetry字段。DSH实际150规则先选首条再保存，跳回第150条、有效期输入可编辑/聚焦/可见；后台轮询不再清掉错误；修正为5秒后保存成功 |
| U14 | 普通保存、另存为、导入保存一致校验 | 通过（自动回归）；完整原生导入流程未验收 | Controller对save/template.save/template.update统一persistableProfile；新增非法数字不发gateway回归；普通、另存为、导入后的编辑器均走该请求路径；原生选文件依U07 |
| U15 | 分方式草稿、选择篮、嵌套快捷键隔离、模板独立身份 | 部分通过；完整DSH组合未验收 | React方式草稿、容差取消、模板身份；DSH浏览RAW64返回原条件判据，遥测右键加入状态监视→配置目标与容差→正式保存全链；其他选择篮组合未逐一人工验收 |
| U16 | 滚轮防误触、长名称、大量规则/模板遥测、滚动保持、防重复 | 部分通过；物理滚轮和事件长流未验收 | React wheel 回归、重复请求回归；DSH 150规则选中最后一条、120模板遥测、长名称；物理滚轮/事件长流滚动保持未验收 |
| U17 | 历史监视记录窗口及导出 | 部分通过；原生导出未验收 | DSH 查看运行、9条归档事件及清空后仍保留；导出完整流程随U07未验收 |

## Agent、视觉与交付

| 编号 | 验收项 | 状态 | 证据 |
|---|---|---|---|
| A01 | NativeAgentPane 展开/收起、同型号会话与其他插件一致 | 通过 | 从型号库写入未发送草稿，在监视NativeAgentPane读到同一草稿；开关收起/展开恢复 |
| A02 | 页面切换、收起面板、草稿恢复；切型号上下文隔离 | 通过 | DSH A草稿/B空草稿→写B→回A恢复A；没有发送消息、配置模型或调用外网LLM |
| A03 | 监视工具实际注册/调用，型号权限及状态变更授权 | 部分通过；真实审批弹窗未验收 | 隔离 DSH tools.execute + sessionController.resolveAgent：A读OK，A会话读B MODEL_SCOPE_DENIED；13注册工具和批准前后复核由单测覆盖。实际授权弹窗/LLM派发未验收 |
| V01 | 浅/深主题，同尺寸前后图，常用窗口尺寸 | 部分通过；全页面尺寸组合未验收 | 基线/整改1280×800同尺寸；1024×768、1440×900编辑器实测；浅/深常用工作台及编辑器，未穷举每个弹窗全部尺寸 |
| V02 | 100% / 125% / 150% 缩放 | 未验收 | 100%视口已测；125%/150%不能由viewport或DPR推定，IAB键盘缩放未获得有效缩放证据 |
| D01 | TypeScript、Node、Native 全套及新增回归 | 通过；一项可选oracle跳过 | TypeScript通过；Native19/19；完整Node267通过/0失败/1跳过（解码器原版oracle缺额外程序）；React DOM13/13包含七计算实际Native链 |
| D02 | Release 包、解压 smoke、源码标识与提交一致 | 通过 | 从ZIP解压TGZ，最终目录Runtime执行11项专项通过；Release、sourceDirty=false且完整sourceRevision与提交一致。随包`delivery-result.json`记录最终文档提交后的完整SHA及复验结果 |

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
- 部分测试用合成协议及本机回环UDP，未建立设备连接、未发送实际遥控；UI草稿从未发送给LLM。
- `MonitoringRuntime`、`MonitoringProfileCodec`、`MonitoringProfileStore`、`MonitoringSessionManager` 和 `MonitoringTemplateStore` 未作产品改写；新增 Native 测试链接既有实现。
- “部分通过/未验收”是明确的交付边界。本报告不宣布完整1:1迁移或用户最终视觉验收已完成。
