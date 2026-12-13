# 型号主目录、工作区与会话整合（0.3.0）

基线：`c4e6d97e620af96c40484fdafcfb08eae22e0395`。开发分支：`codex/feature/vtsuite-model-workspace-unification`。独立 worktree：`D:\Data\AIFile\codexWorkTree\VTSuite-model-workspace-unification`。

## 使用流程

创建型号时填写名称和主文件夹，编码与说明可选。主目录可已经存在，也可填写尚未创建的绝对路径。程序保留原文件，补齐并登记“协议、工程资料、代码、数据、指令、测试细则”六个目录。试验数据对应型号下的“数据”，其数据库子目录为“数据/database”。

创建成功后关联一个原生 DSH Workspace；右侧 Agent 的新会话通过该 Workspace 创建，cwd 由 DSH 从 Workspace 主目录确定。型号名称不要求唯一；若已被其他原生 Workspace 用作标题，保留新工作区的合法默认标题，不因显示名称冲突留下未登记型号。可以创建多段对话，在顶部会话选择器切换，也可在 DSH 原生工作区树中打开。已有型号没有主目录时仍可正常加载，使用“设置主文件夹”补齐，原登记路径不迁移。

弹窗圆角、阴影与遮罩直接使用官方 Modal 的 --dsw-radius-panel、--dsw-elevation-prominent、--dsw-mask-blur 和 bg-mask-1。

初始化 Git 默认关闭；本机需已有 Git 命令，未安装时会明确提示取消该选项或安装 Git。选中时检查当前目录及父级仓库，复用已有根仓库，拒绝在别的仓库内部静默初始化嵌套仓库。只执行本地 git init，不创建远端、不提交、不推送、不修改全局用户信息，也不生成 .gitignore。目录外登记资料不自动纳入主目录 Git。

## 官方接口与组合

已检查本机 DSH 0.2.1-rc.3 实际安装的类型和实现：

- Client：`ctx.workspaces.create({path})`、`ctx.sessions.create({workspaceId})`；workspaceId 与 cwd 互斥。
- Host：`workspaceController.create({path})` / rename、`sessionController.create({workspaceId})`、`workspaceRegistry.list()`。
- Workspace 的权威 sessionIds 校验 Session header 中不可变 cwd；不是只比较客户端自报的目录字符串。
- `SharedSidebar` 保持常驻，官方 `sidebar.workspaces` 仍只挂载一份。第一列保留型号、DSH 和插件管理入口，DSH 新会话与系统面板移到第二列，工作区及未分组列表继续使用原生组件。
- DSH 导航通过官方 brand Slot 及 FishLogo fallback 展示 Logo。ui-primitives、React、react/jsx-runtime 均为 Client external，不随本插件打包另一份 React。型号入口、列表和空状态统一使用 SatelliteMark。
- `shell.overlay` 提供常驻标题栏按钮，Windows 使用官方预留区域和 no-drag；调用 layout.toggleSidebar，Mod+B 仍由 ui-layout 原生命令处理。
- 原生 Conversation Factory、SessionProvider 和输入框保留。仅在本插件嵌入容器内为原生 composer 设置自动上边距，使空白会话的输入也在底部；工具栏位于顶部。
- Desktop 文件选择优先使用原生文件窗口和官方 `__DSH_HOST_PATHS__.pathFor(File)` 桥得到真实绝对路径；不读取或上传文件内容，不使用 fakepath。非 Desktop 的 Windows Host 可通过插件 Remote 打开系统文件选择器。目录选择优先使用官方 Desktop bridge，手动输入始终保留。
- 搜索复用原有工具，增加 offset 按需分页。结果使用浏览器原生 Popover 浮层，限制可用高度并独立滚动，Esc 由原生浮层机制关闭；不增加 Mod+B 或其他全局快捷键监听。

## 数据与会话兼容

仍为 schemaVersion=1，不另建型号数据库。Model 的 rootPath、workspaceId、agentSessionIds 均为可选字段，modelId 保持稳定。agentSessionId 继续保存最近一次会话；agentSessionIds 保留原来及后续显式关联。

旧会话若 cwd 与新主目录不同，DSH 不允许直接迁入新工作区。保留旧会话入口并标注“旧会话”，不改写 cwd，不删除或归档；新会话全部按 workspaceId 创建。关闭右侧面板只是收起 UI，不 cancel、archive 或 delete Session。切换时由原生 Conversation 保存文字草稿；不声称未发送的浏览器 File 附件可以跨软件重启完整恢复。

资料状态用实际文件探测区分“暂无资料”“目录已就绪”“资料可访问”“部分不可访问”。刷新时按既有数量、深度和时间上限探测是否存在文件，不读取全文、不建立索引、不监听文件。

## 型号范围与通用工具权限

VTSuite 工具以 Host 提供的 exec.agent.id 确认真实 Session，从官方 Workspace membership 或保留的旧会话关联找到型号。默认缺省查询范围为该型号；其他 modelId、sourceId、resourceId 被拒绝，并返回 MODEL_SCOPE_DENIED。型号会话中的 model_list 也只展示当前型号，不能通过 model_create 新建其他型号。普通未关联型号的 DSH 会话保留原有综合库管理能力，UI 操作仍通过正式 Client/Host Remote 调用业务服务。

型号信息、主目录、工作区和资料来源通过正式 system-prompt/assemble 上下文加入，不再把型号信息自动塞入第一条用户消息。提示词不承担权限约束。

本次实际 Host 检查的通用工具策略为 workspace-write，workspaceRoot 是会话 cwd。该策略不等于禁止读取目录外内容。VTSuite 的保障是已登记资料的型号范围，不是操作系统沙箱；用户允许登记目录外资料，因此也不是主目录的绝对路径隔离。DSH 通用文件/终端工具遵循自己的 sandbox policy/backend，本插件不调整或扩大这些权限。

## 当前验证记录

- 自动测试：23 通过、0 失败、0 跳过；typecheck 通过。
- 新增测试覆盖中文空格目录、已有文件不覆盖、四目录与来源、旧数据兼容、真实路径/Junction 重复拒绝、真实 Windows ACL 写权限拒绝、Git 默认/初始化/复用/嵌套拒绝、跨型号工具拒绝、75 文件分页。
- 独立开发 Host 真实 Agent 与 Workspace membership 检查通过。工具跨型号读取、打开、定位、搜索及来源查询均返回 MODEL_SCOPE_DENIED；正式上下文包含型号和 workspaceId。
- 开发界面已创建三段真实模型对话，原生工作区树显示三段会话；原有未分组历史仍可见。未发送文字草稿在会话切换后恢复，收起面板不停止正在执行的回复。
- 开发 Host 重启后型号主目录、workspaceId、三段会话及当前会话恢复。
- 75 条搜索结果按需分页、独立滚动，实际指针点击前后工程资源位置与主区 scrollTop 相同。
- 日常 Desktop 已实际完成型号创建、Git 默认关闭、空目录灰色状态、已有型号设置主目录、本地 Git 初始化、重复物理主目录拒绝，以及原生文件与目录选择。原有 2 个型号和 6 条来源完整保留；验收后共 3 个型号、15 条来源。新增测试型号、测试文件和会话保留在本机供用户复核。
- 天问二号的三段非空原生会话可在工作区树及型号历史中打开；原有旧会话、未分组历史及原生“新会话”验收生成的空会话均保留。实际 Desktop 重启后 rootPath、workspaceId、最近会话和全部历史关联一致。
- 实际模型调用完成本型号搜索、DOCX 读取、打开及定位。另有真实 Word 窗口与 Explorer 选中文件的截图；并非只以 REQUEST_ACCEPTED 代替操作系统结果。用 Word 编辑并保存后，同一 Agent 从磁盘读取到了新增正文。跨型号 resourceId 的实际模型调用返回 MODEL_SCOPE_DENIED，未返回正文。
- 日常 Desktop 的 75 个真实本地文件搜索：首批 50、继续加载至 75，浮层独立滚动，工程资源位置保持不变，命中文件下方可展开正文，Esc 关闭通过。
- Desktop 连续 50 次型号/DSH 切换，每次只有一个导航及一个资源管理器。型号主区和原生会话列表各自的滚动位置恢复通过，原生会话创建、搜索、选择及 DSH 系统面板入口通过。
- 深色和跟随系统浅色均完成实际 Desktop 截图，已恢复原偏好。实际窗口分别检查 1281×821、1017×821 和最大化 1440×852；窄窗口可展开导航、收起 Agent 并操作资料。当前显示器无法提供原生 1920×1080 窗口，该尺寸另以同一编译产物的 IAB 视口补充检查：导航 56px，第二列在型号/DSH 中均为 223.5px，各只有一份，无页面横向溢出。不得把 IAB 截图标记为原生 Desktop 截图。
- 最终 TGZ 仅含 9 个运行文件，无 node_modules。已将其直接解压到固定安装目录，并从该目录冷启动日常 Desktop，真实型号、原生 Agent 历史及搜索/正文读取通过。React 与官方 ui-primitives 继续由 DSH 提供。
- 标题栏按钮始终可见，收起/展开通过。实体 Ctrl+B 尚待用户核对；自动化注入没有触发 Electron 原生快捷键通道，官方快捷键窗口确认 Ctrl+B 绑定仍存在，未改写绑定或添加第二套监听。此项不记为 GUI PASS。

证据保存在本机 `.local/evidence`，不将 Profile、catalog、会话内容或临时测试插件提交到 Git。

## DSH 0.2.1-rc.3 的已知边界

原生会话列表的 HoverCard 在自动化快速切换页面时，曾出现悬浮卡片短暂停留于窗口左上角。源码显示它使用 portal，锚点隐藏后的矩形为零；其关闭依赖指针离开、锚点交互或卸载。当前公开接口没有全局关闭 HoverCard 的能力。这是实际自动化观察，尚未确认实体鼠标是否同样触发；没有将其宣称为已修复，也没有通过全局 CSS、私有 Context 或卸载重建原生列表规避。

原有 `@deepseek-ai/dsh-mcp-client@0.2.0-rc.2` 与当前 DSH 的版本不兼容提示仍保留。本轮未升级、卸载该插件或赋予版本豁免，也未把它的工作流列为已通过。

## 日常 Desktop 更新方法

1. 退出 DSH Desktop，确认其管理的 desktop Host 已退出。先备份 desktop Profile 和当前 catalog；保留其他插件、配置及原资料。
2. 将完整构建 Bundle 解压到新的固定目录，使用安装随附 CLI：`dsh plugin --profile desktop link <完整构建包目录>`。安装随附 pnpm 11 的 link 会更新工作区 overrides 与实际目录链接；已有 dependencies 中可能仍是旧路径，应只把本插件的依赖声明同步到新固定目录，再核对实际链接与版本。
3. 重新启动现有 DeepSeek Harness.exe，检查“型号”入口、旧记录与会话，再做实际验收。catalogPath 保留原值，不强制迁移。

本轮未检查或修改 dsh-liangshen。没有修改 Vibe-Testing、VTP、VTC 或 VTM，没有开发 Gitea、全文索引或文件监听。开发与验收期间保持独立分支；用户于 2026-10-28 明确要求将本轮集中提交并合并到 main，交付按该最新指令执行。实体 Ctrl+B 尚未核对的状态仍保留，不将合并指令当成该项功能已经通过的证明。

## 插件页中的两个子项

`@vtsuite/all` 是统一安装的 Bundle，包含两个互相配合的插件，不是重复安装：

| 当前入口 | 实际作用 |
| --- | --- |
| `./plugins/library/index.js`，id `vtsuite-library` | 综合库 Host 服务：型号与来源登记、搜索、正文读取、打开与定位，以及 11 个 Agent 工具和型号范围校验。 |
| `./plugins/library-ui/index.js`，id `vtsuite-library-ui` | 客户端工作台及 Host Remote：型号页面、常驻统一侧栏、工程资源管理、主目录初始化，以及原生 Workspace/Session/Agent 组合。 |

DSH 0.2.1-rc.3 的 `readPluginMeta` 对相对路径入口直接跳过展示元数据，因此即使源码 package.json 有 description，插件页仍可能只显示技术路径。这是当前条目名称不直观的原因；本次说明不声称已经修改实际插件页的展示名称。正常使用应保留两个子项启用，统一安装或更新 Bundle。单独禁用 UI 时还需恢复原生 ui-sidebar，详见安装说明。

## 本机安装结果

- 运行入口：`D:\Data\AIFile\DSH\DeepSeek Harness.exe`，日常 `desktop` Profile。
- 安装目录：`D:\Data\AIFile\VTSuite-plugins\vtsuite-all-0.3.0\package`，来自最终 TGZ 的解压文件。
- 原 Profile 与 catalog 备份：`D:\Data\AIFile\DSH-backups\desktop-vtsuite-unification-20261027T155713Z`。
- 登记库沿用 `%LOCALAPPDATA%\VTSuite\profiles\vtsuite-library-ui-dev\catalog.json`；未迁移原资料。
- 其他插件依赖声明和原 `cordis.patch.yml` 保留；只更新 `@vtsuite/all` 的固定目录引用。
- 交付 ZIP：`artifacts/VTSuite-Library-0.3.0.zip`。这是依赖现有 DSH Desktop 的完整插件包，不是另一个独立 EXE。

## 旧型号目录整理

先备份型号和资料登记，停止录波、关闭历史读取和编辑，再在型号资料页选择“整理目录”。普通浏览不移动文件。

- “试验数据”列出真实文件。未占用的旧录波与协议快照、WAL、SHM 及同名派生库按会话迁入 `数据/database`。有锁、冲突或缺少协议快照的文件留在原位。不要手删边车或锁。解除占用后可再整理。历史查询在默认数据库目录中也会读取仍留在数据根的旧会话。
- 已登记的自动生成独立 BIN 归入 `指令/独立指令/YYYY-MM-DD`。旧运行时缓存文件只复制，原缓存保留。细则生成的 BIN 放在 `指令/<细则文件主名>`。自选外部目录保持原位。
- 测试细则文件放入型号根的 `测试细则`。旧版 `.vtsuite/testing/drafts` 下的草稿可直接读取，整理时保留原名，下一次保存按细则名、日期和校验值命名。旧版重名或重复 ID 不覆盖。发布快照、记录和锁仍由内部目录管理。
