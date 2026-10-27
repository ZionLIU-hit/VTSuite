# 综合库工作台

> 本文保留第二阶段 0.2.0 的历史设计/验证记录。0.2.1 已改为常驻 SharedSidebar，当前组合和验证见 [shared-sidebar.md](shared-sidebar.md)。

## 设计方向

沿用 VTP 工程资源页的浅色面板、分组资源和清晰边界，去除 VTC/VTM 服务卡片。深海蓝导航 #17334c，操作蓝 #246bdf，页面底色 #f3f6fa，内容白 #ffffff，正文 #20324a，分隔线 #dce2eb。使用 Segoe UI / Microsoft YaHei UI，标题 24–26px、正文 14px、辅助信息 12px，真实路径使用等宽字体且允许换行。

型号模式是导航、型号资源管理器、工程资源、Agent 四个职责区域。资料概况和检索状态是并列的两块概况；资源按协议与配置、工程资料、代码与脚本、试验数据分类。空状态引导创建型号和登记已有路径，不提供静态资料。

## DSH 0.2.1-rc.3 组合方式

- 保留官方 ui-layout 根节点，使用 main keyed Slot 选择综合库或原生对话。
- 型号模式在官方 sidebar 单占位 Slot 注册专用导航/型号列表；离开时释放该注册，恢复原生 sidebar 及对话管理器。共享原生 sidebar 轨道和折叠控制，不用 CSS 隐藏原生元素。
- DSH 原生侧栏中添加“型号”和“DSH”导航项。型号模式由 VTSuite 自有品牌及内容占据，返回 DSH 时品牌和会话列表恢复。
- 右侧使用官方 conversation.content Factory（variant=embedded）和 SessionProvider，保持原生历史、输入、工具调用、流式结果和模型通信，不使用文件预览栏代替。
- 每个型号保存一个可选 agentSessionId。旧 schemaVersion=1 JSON 无此字段仍有效。DSH 自己持久化会话，本插件只保存关联；型号切换以独立 SessionReference 绑定，进入 DSH 不改动原生主会话选择。
- “新会话”是一次性用户操作，消费触发后更新 Host 关联并刷新本地快照；切换型号不会再次消费同一触发。
- Client 通过正式 Typert Remote 描述符调用 Host。Remote 适配器通过真实 ToolRuntime 执行原有工具，并复用同一个 vtsuiteLibrary 服务实例。客户端不接触 catalog.json。
- 型号删除只删除型号与来源登记；来源原始文件、DSH 会话保留。没有增加第二套型号数据库、全文索引或监听器。
