# 遥测录制与历史查询

在遥测工作区启动记录，或在启动接收时选择自动记录。保存目的地位于当前型号登记的目录。停止记录后，原始报文、观测和对应协议可以离线查询。

## 打开记录

1. 选择型号并加载与记录对应的遥测协议或协议集。独立工位也可以选取本地录制目录。
2. 在侧栏打开「历史查询」，选取包含原始报文 SQLite 的目录和所需录制会话。
3. 设定接收时间和变量。可以在查询页搜索或浏览，也可以在实时遥测表、临时页面中右击所选行后加入历史查询。待选窗内可以继续添加、删除或确认。确认后仍可调整条件。
4. 「数据查询」打开结果页。「图像查询」绘制所选变量。「历史回放」按所选区间重建遥测状态。每个查询固定执行时的录制上界。重新执行可纳入之后收到的报文。

多个结果使用同一行标签切换。空间不足时，当前结果保持可见，其余折叠到标签栏末尾的菜单，可从菜单打开或关闭。

表格支持原始采样及每秒末次，显示源码、工程值或两者。选择原包详情可核对对应会话和物理包序号。缩放到较小范围后可读取具体样本。全量 CSV/XLSX 数据与报告引用同一个查询。

「图像查询」直接打开时序图。需要查看配对图时，打开「曲线设置」，在「子图类型」中选择 XY 或 XYZ，再设置坐标轴和轨迹。

已选变量按组折叠后仍参与查询。可用 Ctrl 选择多项、Shift 连选，按 Delete 或点击「移除选中」移除，也可以右击移除单项、选中项或整个分组。拖选结果单元格后按 Ctrl+C 可复制选区。在选区内右击并选「复制含表头」，可连同变量名和数值模式粘贴到表格中。「当前视窗数据」也可复制选中的整行。

图窗的「全遥测回放」菜单可从当前绘图范围起点启动。回放步长可以输入到毫秒，前进或后退不足一个完整步长时，对应按钮会禁用。导出默认使用 XLSX 和工程值，可切到 CSV 或改选内容。运行中可以取消导出，错误会留在导出对话框中供修改后重试。

在图工具栏的「曲线设置」中选择子图、坐标轴、系列显示和配对容差。「绘图模板」菜单可保存或打开 VTM 的 .vtplot，也可进入「脚本绘图」。编辑器使用 VTM 自带的绘图脚本语法和当前查询的变量目录。语法错误会显示行号，成功应用后可以保存为带编译图形设置的模板。普通 PNG/JPG 保留当前图例位置；需显示全部条目时选择「导出完整图例 PNG」。

时序图和状态阶梯图左上角的「曲线」显示已选数量和查询变量总数。打开曲线总览可单独勾选、全选或全不选。全选会将本次查询的全部变量显示到当前子图。右键绘图区或图例，也可批量显示或隐藏当前子图已配置的曲线。隐藏曲线保留颜色、线型、坐标轴及图例位置。要移除子图中的变量，请在「曲线设置」里打开「当前图曲线」。

多子图时，拖动图例中的曲线条目可移动曲线。需要原图和目标图同时显示时，在「曲线设置」中用「引用到…」。拖图例空白处或按住 Alt 拖条目可移动整块图例。

在图中右键添加纵向辅助线，会显示时标及各曲线读数。拖动辅助线可改变采样位置，拖动读数标签可单独调整标签位置。大整数以十进制完整显示，普通小数默认保留最多六位小数。

在同一 XYZ 子图对比两组三轴变量时，打开「曲线设置」，选 XYZ，再点「添加轨迹」。逐条指定 X/Y/Z、源码或解码值、颜色与线型，拖动图面可旋转同一坐标系。三天长窗的 XY 和 XYZ 会先按配对容差匹配各轴的真实样本，首次打开所需时间取决于原始配对数。

在时序图、状态图和 XY 图中，在绘图区长按左键后拖动可框选放大，也可从工具栏启动一次框选。中键拖动平移，双击恢复。XY 图的滚轮围绕指针缩放 X 轴，Ctrl 加滚轮缩放 Y 轴。XYZ 图的左键拖动旋转，中键或 Shift 加左键拖动平移，滚轮缩放，双击回到初始视角。悬停和点击样本可核对真实的接收时间、物理序号及数值。

## DSH Agent 一次调用的历史取证

`vtsuite_history_investigate` 是历史取证的首选入口，可在一次 Agent 工具调用内冻结新查询，或继续明确给定的 `queryId`，并串接统计、极值样本回查、原包读取及条件区间分页。若用户已提供唯一 `sourceId`（录制 session ID）和变量 ID，直接传入本工具，不要先后再调用 `sources`、`variables` 或对同一 query 重复调用 `describe`。工具会在操作员选择或当前型号登记的目录中解析来源，冻结变量和时间，并生成完整取证回执，包括 `recording` 摘要、全量 `frozenQuery`、样本身份、原包 HEX、全部区间、图/回放状态和续办步骤。为了减少第二阶段模型输入，DSH 展示给模型的 JSON 文本会折叠重复边界与样本身份；完整回执仍保存在工具 presentation metadata，并由结果 UI 展示。`frozenQuery` 是本次取证时对同一 Q 读取的元数据快照；分页或行数计算继续进行后，`totalRowsKnown`、`totalRows` 等状态可能更新。用户后续明确询问最新计数状态时，再对同一 `queryId` 调用 `describe`。已知变量 ID 直接传 `focusVariableId` 和可选 `variableIds`；只有变量名需搜索或存在歧义时，才单独调用 `variables`。新查询也可传唯一 `recordingKeyword`，以及可选半开时间范围；存在多个同名候选时再用唯一 session ID 或明确目录消歧。省略时间时使用录制边界。区间条件由 `intervalCondition` 指定。

请求原包时，极值回执中的 `packetHex` 与 `packetByteCount` 来自同一原始报文；报告包长可直接引用字节数。完整报文只在明确需要时读取：`packetAt` 可设为 `minimum`、`maximum` 或 `both`，默认 `none`。`sampleAt` 控制极值样本精查，也默认为 `none`；统计仍会返回极值、样本数量及精确 `sampleIdentity`。因此平时可以先看到两端极值，确需样本/原包时再选对应极值，不会默认把整包载荷复制两遍给模型。区间默认最多扫描 2000 段；如返回 `intervalsHaveMore=true` 和 `nextIntervalCursor`，用同一 `queryId` 续跑，工具保留已完成页并继续查询剩余区间。

工具默认只读数据。自然语言明确要求在界面开图时传 `openPlot=true`；开图确认后由 Host 捕获 PNG。明确要求操作历史回放时传 `startReplay=true`；UI 在新的回放会话中打开冻结查询并暂停定位到首个匹配区间边界，或定位到用户传入的 `replayTargetNs`。它不会启动物理接收。任一步骤未成功时会返回同一 `queryId`、已完成步骤及失败步骤；将 queryId 原样传回 `vtsuite_history_investigate` 可续办，重复调用不会重做已确认步骤，也不会悄悄创建另一个冻结查询。`readOnlyOnly=true` 可用于错误恢复，强制跳过开图和回放。

收到操作者确认实时帧已更新后，用 `vtsuite_history_finish` 传回同一 queryId 和报告名。Host 通过同一型号会话保存的回放与图形引用退出该回放、读取最新实时状态，然后写 DOCX 并直接返回权威写入回执，包含路径、字节数、行数、时间窗和图形 ID。实时快照失败会在结果中明确标为未确认，报告仍可成功写入；若报告已成功，重试只复用已有报告，不重复生成。该工具保留冻结查询，保存的同一会话调查进度只能用匹配的 queryId 续办。

## 文件与备份

每次录制都以会话 UUID 命名。原始数据库 `<UUID>.sqlite` 保存原始字节、物理包序号、接收时间和来源。`<UUID>.protocol.json` 保存协议快照。旧版记录可直接查询，软件不会批量转换或清理历史数据。

新录制的观测由以下文件共同组成。

- `.observations-v2/<UUID>.sqlite` 保存变量、来源、覆盖区间、解码拒绝记录和分片目录。
- 同名 `.sqlite.parts` 目录内的 `hot-*.sqlite` 保存最新批次及等待归档的数据。默认达到 32 个写批次、60 秒或 128 MiB 编码数据中的任一条件后，在完整包边界轮转。预建的空库使用 `.ready` 后缀。
- 新录制的原包库使用 SQLite `user_version=4`。每条记录独立保存，`raw_length` 记录原始字节数。`length(raw) < raw_length` 表示 Qt qCompress 格式，前四字节是大端原长，其后为 zlib 数据。两者相等时直接读取字节。查询、回放和原包回查会还原原始报文。版本 1、3 仍按原样读取，无需转换。旧版软件不能读取版本 4，请保留新版以便读取新录制。
- `archive.sqlite` 保存无损压缩块、曲线摘要及已归档分片序号。每个块最多 512 个样本。旧的 64 样本块可直接读取。后台线程逐块回读核验，在同一事务中提交数据和归档进度。只有归档成功且查询已释放对应分片时，才回收冗余热副本。

录制期间可随时新建查询。查询按打开时的读取范围合并冷库和未归档分片。已打开的结果保持原有数据范围。接收状态显示待归档分片数。发生归档错误时，热分片保留并继续参与查询，录制期间后台会依序重试。若错误持续，请检查磁盘余量、写入权限和外部占用，并保留整个目录。

停止记录并等到原始与派生记录完成后，复制整个录制目录（含点号开头的子目录和协议文件）。数据库使用期间可能有 SQLite WAL/SHM 文件。查询结果及可重建的缓存与原始报文分开管理。选定错误协议、来源或会话时，请根据页面提示重新选择。

## Agent 工具

DSH 保留 `vtsuite_history_sources`、`vtsuite_history_variables`、`vtsuite_history_open`、`vtsuite_history_page`、`vtsuite_history_packet`、`vtsuite_history_close`。通过工具返回的来源和变量 ID 创建查询，从结果行取得 sessionId 与物理序号后可读取原包。fromNs 包含起点，toNs 为不含的结束纳秒，两个参数均用十进制字符串。结果读取完毕后关闭 queryId。

| Agent 工具 | 本地历史服务 API | 使用方法 |
|---|---|---|
| `vtsuite_history_sources` | `sources.list` | 可传 `keyword`、`fromNs`、`toNs` 查找与指定时间窗相交的录制，再用 `offset`、`limit` 浏览匹配结果。 |
| `vtsuite_history_variables` | `variables.list` | 传入录制的 `sourceId`；可用 `keyword` 搜索变量。重名时依据变量 ID、单位、来源与包标识选择。向 open 传目录项的 `id`。 |
| `vtsuite_history_describe` | `query.describe` | 传 `queryId` 读取变量顺序、来源、接收时间范围、各录制的冻结水位和采样口径。`totalRowsKnown=false` 时 `totalRows` 为 null，不表示零行。 |
| `vtsuite_history_sample` | `query.sample` | 传 `queryId`、`variableId` 和一种定位方式。按身份时原样传回 `sampleIdentity`；按时间时传 `targetNs`。返回匹配类型、命中样本和有符号的 `deltaNs`（命中时间减请求时间）。 |
| `vtsuite_history_find_change` | `query.change` | 传 `queryId`、`variableId`、`direction`（`next` 或 `previous`），可指定 `anchorNs`、`valueMode` 和数值变化阈值 `threshold`。继续查找时把上次返回的 `nextAnchor` 原样传回，保留同一纳秒内的帧位置。 |
| `vtsuite_history_statistics` | `query.statistics` | 在同一个冻结范围内统计原始观测。省略 `variableIds` 时统计全部已选变量；可指定子集及 `valueMode`（`raw` 或默认 `decoded`）。数值变量返回有效有限值的均值和极值，状态变量返回状态分布；各变量均报告样本数、有效数、无效数和各质量计数。 |

**从极值回到原包。** 在历史目录中选定录制和变量，调用 open 保存 `queryId`。调用 statistics，在对应的 `variables[]` 项中取 `minimum` 或 `maximum`。将其中的 `sampleIdentity` 交给 sample，再把该身份的 `sessionId` 和 `sequence` 交给 packet，全程使用同一个 `queryId`。同纳秒多帧时，`sequence` 标识物理包，`logicalFrame` 和 `observationOrdinal` 区分包内观测。纳秒、物理包序号和精确整数值按返回的十进制文本传递。

正在录制时，旧查询保留打开时的物理序号上界，即使追加包与旧包具有相同接收时间。要纳入追加的数据，可用同样的条件重新 open；两个查询用完后分别 close。

带筛选条件的目录项用 `matchFields` 列出命中的字段。按时间筛选的录制还返回 `matchedRange`；筛选结果的 `total` 和 `nextOffset` 用于翻页。变量目录中的 `id` 是查询列 ID；范围描述中的 `frozenBounds[].upperSequence` 是每个录制允许读取的最大物理包序号。

取样结果的 `matchKind` 可为 `exact_identity`（样本身份命中）、`exact_time`（指定时间有采样）、`nearest`（邻近点）或 `none`（没有命中）。`targetNs`、`matchedNs`、`deltaNs` 分别给出请求时间、实际时间和时间差；无匹配时后两者与 `sample` 都为 null。用时间查询只能取回一个样本，需要区分同纳秒的多帧时请传身份。

统计按 `variableIds` 的顺序返回 `variables[]`。`sampleCount` 含全部观测，`validCount` 只计质量 VALID，`invalidCount` 包含其余质量；`qualityCounts` 分列各类数量。均值使用有限精度，对有效、有限的数值观测计算。没有可统计的数值时 `mean`、`minimum`、`maximum` 均为 null；有极值时可从 `minimum.value`、`maximum.value` 取精确值文本。状态分布位于 `stateCounts[]`，每项给出 `value`、`label` 与 `count`。变化查找在 `change.before.value`、`change.after.value` 返回变化前后值；读到边界时以 `change=null` 结束。

对纯整数输入，统计先精确求和，再按样本数做除法，结果用十进制字符串返回。可在 18 位小数内写尽时 `meanIsExact=true`；其余整数均值向零截到 18 位小数。浮点输入的均值按有限精度计算。`meanIsExact=false` 时，调用方应保留近似值的含义。

## 用同一个查询查区间、出图和导出

先用 `vtsuite_history_open` 选取录制、变量和接收时间窗。保存返回的 `queryId`，供下面四个工具重复使用。绘图和导出的子范围均采用十进制纳秒字符串 `[fromNs, toNs)`，必须落在原查询范围内。省略子范围时使用整个冻结窗口。

| Agent 工具 | 本地 API | 结果 |
|---|---|---|
| `vtsuite_history_find_intervals` | `query.intervals` | 按一个变量查找符合条件的连续时间段，返回起止时间、持续时间、首末样本身份和结束原因。 |
| `vtsuite_history_plot` | `query.plot` | 返回绘图数据摘要，可用来核对变量、配对规模、返回的代表点、轨迹断点和孤点。 |
| `vtsuite_history_open_plot` | `query.open_plot` | 请求当前型号的已连接工作区打开历史图，等待其绘制确认。返回绘图请求 ID 和原查询 ID。使用这一入口可以让操作员实际看见图形。 |
| `vtsuite_history_export` | `query.export` | 从同一个查询生成 CSV 或 XLSX，返回文件路径、范围、行数、列和字节数。 |

查询区间时，指定 `variableId`、`valueMode`（`raw` 或 `decoded`）、`condition` 和最短持续时间 `minDurationNs`。例如，电压低于 22 V 且至少持续 2 秒的条件为 `{"kind":"numeric","operator":"lt","value":"22"}`，持续时间传 `"2000000000"`。数值比较支持 `lt/lte/eq/gte/gt`；枚举状态支持 `{"kind":"state","operator":"eq","value":"ON"}`。不同录制、来源、通道或连续时间段分别计算；无效观测和已知缺口会分开区间。边界处请结合 `endReason` 和 `rightCensored` 判断可确认的持续时间。若 `hasMore` 为 true，将返回的 `nextCursor` 原样传入下一次调用的 `afterCursor`。

绘图时，时间曲线使用 `plotType="time"` 及所选 `variableIds`；XY 使用 `plotType="xy"`、`xTelemetryId` 和 `yTelemetryIds`；XYZ 使用 `plotType="xyz"` 和 `trajectories`，每条轨迹指定 `id`、`xTelemetryId`、`yTelemetryId`、`zTelemetryId`，可提供十进制纳秒 `toleranceNs`。摘要与可见图使用同一份冻结数据。需要改变坐标或显示时间范围时，继续使用原 `queryId`。

导出指定 `format="csv"` 或 `"xlsx"`、文件名 `filename`，可选 `variableIds`、`sampling="raw"` 或 `"second"`，以及 `valueMode="raw"/"engineering"/"both"`。每秒末次先限制到所选窗口，再按录制和数据域在每个 UTC 秒内保留每个变量的最后一次实际观测；部分秒只使用窗内数据，时间列显示该组最后一帧的时间。Excel 默认导出当前结果中的全部遥测，也可以展开“导出变量”只勾选需要的项。首列为接收时刻（北京时间），显示到毫秒。其他列按查询顺序列出变量名称和遥测 ID。同时选原码和工程值时，每个变量分成两列。64 位原码以文本保存。CSV 继续保留纳秒时间戳、来源、通道、会话、序号、逻辑帧和质量。

## Agent 控制回放和导出 Word 报告

在同一 DSH Profile 中打开对应型号，并在遥测工作区加载与录制匹配的协议。Agent 用 `vtsuite_history_open` 获取冻结的 `queryId`。回放、图窗和报告均可引用这个查询。回放重建协议的完整遥测状态，报告可只选其中几项。

| Agent 工具 | 本地服务操作 | 参数与回执 |
|---|---|---|
| `vtsuite_history_replay_open` | `agent.replay.open` | 传 `queryId`。工作区在录制起点显示回放控制和历史值，返回独立的 `replayId`、实际 `currentNs` 和界面联动状态。默认停在起点。 |
| `vtsuite_history_replay_seek` | `agent.replay.seek` | 传原 `queryId`、`replayId` 和十进制纳秒 `targetNs`。可选 `timelineId`、`mode`（`jump`、`forward` 或 `backward`）。用回执的 `currentNs` 与 `displayLinked` 核对实际显示位置。 |
| `vtsuite_history_replay_close` | `agent.replay.close` | 传同一对 ID，退出回放并从实时遥测重新读取当前值。`liveRestored` 表示恢复结果，查询仍可继续用于出图或报告。 |
| `vtsuite_history_report` | `query.report.agent` | 传 `queryId`、文件名；可选标题、变量、采样、值模式、模板和时间子窗。成功后返回 DOCX 路径、冻结查询 ID、范围和实际行数。文件存放在型号的“历史查询”目录，独立工作台使用当前 Profile 的历史导出目录。 |

含图报告使用实际画面的引用。调用 `vtsuite_history_open_plot` 时传 `capturePng:true`，等待回执中的 `capturedFigure:true` 并保存 `requestId`。导出报告时把它放入 `figureRequestIds` 数组。每幅图须来自同一冻结查询、与报告相同的时间范围，图中变量须属于报告列。可在开始回放前备好图，也可在退出回放后备图；最后再关闭查询。报告分别列出完整结果行数和模板实际展示的预览行数，图注列出图种、时间窗及变量。

Agent 可以直接使用操作员已选的目录，也可以在当前型号会话中向 sources 提供已登记的试验数据目录。成功列出录制后，使用 variables 的 sourceId 即可查询该录制的变量，后续调用延用这次会话选择。工作区自身的目录偏好由操作员成功选取目录时保存。

## 分页和曲线缓存

交互查询用 deferTotal 跳过首屏全量计数，到末页前显示已读取行数。未指定该选项的调用保留原有精确计数。协议快照按文件内容缓存，当前协议目录按协议实例和版本刷新。曲线缓存限于同一查询的相同窗口、变量顺序、像素宽度和显示选项。导出沿用完整数据查询。

离线回归用 10 变量、2 Hz、3 天的合成记录，逐页比对 518400 行原始数据及 259200 行按秒数据的时间戳和内容。首、中、尾三个窗口分别比较 CSV 字节和 XLSX 单元格。首屏与 1200 像素曲线耗时包含打开查询，不计 UI 绘制。

历史查询的「浏览选取」进入遥测显示，完成后返回当前查询草稿。选中变量按协议中的包名分组，仍以来源、分包 ID 和遥测 ID 区别同名项。分包缺少名称时优先显示分组名。

对于时间跨度至少 30 分钟、至少 4 条曲线、已冻结上界的紧凑观测库，时域视口可按变量分组并行读取。最多使用 4 个工作线程，按原始请求顺序组装结果，取消或异常时不缓存部分曲线。表格查询、精确采样与导出路径保持原有行为。
