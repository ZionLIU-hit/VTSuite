# UDP 拆帧与协议包长迁移说明

## 来源与版本增量

- 本轮 VTSuite 迁移基线仍为 VTM 1.9.0 commit `3eb8d7281d5fea5df7a33faaf64b8d26c4e56004`。
- UDP framing 的增量行为来自 VTM commit `d091c5dbeeeb4d38c52c6b0c284d07afc966cb34`，固定文件为 `Software/VTMonitor_pure_1.1/docs/PROTOCOL_FRAMING.md` 与 `Software/VTMonitor_pure_1.1/tests/test_datagram_framing.cpp`。
- 本说明记录 VTM framing 增量的语义和当前 VTSuite 证据范围；VTSuite 端到端演示与最终整包验收单独列出，不以定向测试替代。

## 高频接收与录制核对

接收线程逐包交给原包录制器，逐逻辑帧解码并更新实时值、公式、监视规则和派生观测。绘图缓冲区保存当帧的值、精确整数、数组、质量、来源时间与序号。界面调用 `tm.samples.read` 时，按本次订阅条件选择字段并生成 JSON。缓冲区最多 4096 批、约 16 MiB，`bufferedBytes` 按内存中的字段及可变数据计量。游标落后时仍返回 `gap`，实时窗口不承担完整历史存储。

原包库保持 WAL 和 FULL 同步。写入线程按最多 20 ms 或 2048 包聚合事务，停止时立即唤醒并排空队列。接收、解码与写入是不同阶段。录制停止后先核对原库 `session` 正常关闭且拒绝数为 0，再数 `packet` 行。派生观测在同名索引库旁的 `.parts` 目录下，统计归档库及未归档热分片中 `compact_block.samples` 的总和。不得将归档清单和归档块重复相加。

单包单帧、每帧 32 个有效标量的回环夹具应满足发送成功数、实际接收数、解码数和原包行数一致，派生样本数为原包行数的 32 倍。含聚合帧、条件字段或无效帧的实际协议应分别按协议定义核对。

## 协议内的帧长度

内部帧长度由 `telemetryModel.templates[].fields[]` 中 `role: packet_length` 的字段定义。长度字段以自己的 `byteOrder` 读取，和遥测值的字节序分别处理。

| `lengthInterpretation` | 帧长度解释 |
|---|---|
| `data_bytes_minus_one` | 完整帧字节数 = 字段值 + 长度字段结束偏移（不含该位置，单位字节）+ 1。TW2/ZLQ 六字节主头的长度字段结束位置是 byte 6，因此帧长是字段值 + 7。 |
| `frame_bytes` | 字段直接给出内部完整帧长度。 |

`minimumFrameBytes` 只保障物理字段提取所需的最小字节数，不是线上报文精确总长。旧 `GroupFrame` 模板没有包长字段时，其 `dataLength` 继续限制物理字段提取，并保留缺字段时的 `ParseError`。两种情形都不能代替精确拆帧规则；无法表达的协议应配置模板，不按固定偏移猜帧长。

兼容性载入规则也属于协议行为：旧 Satellite XML/JSON 六字节主头可补齐 `data_bytes_minus_one` 规则；旧动力学导入模板中 bit 64、width 32 的包长字段，根据原有 TW2 定义补齐为 `frame_bytes` / `LittleEndian`。用户显式配置的长度解释和字节序优先保留。保存为正式 JSON 后字段必须随 `telemetryModel` 往返，不依赖原 XML 路径。

## UDP 封装与内部拆分

`telemetryModel.datagramFraming` 约定接收封装开关，例如：

```json
{
  "lengthPrefix16": true,
  "markerLength32": true,
  "concatenatedPackets": true,
  "trailingZeroPaddingBytes": 2
}
```

- 单帧 UDP 可直接从内部 packet identifier 开始；完整 datagram 交给帧解码器，不丢弃前两个字节。
- `lengthPrefix16`：前两字节是大端后续区域长度，必须等于 datagram 总长减 2。校验成功后才按协议包长拆分后续区域。
- `markerLength32`：`FE FE FE FE` 后跟四字节小端 datagram 总长度。匹配后去掉八字节外层头，再交给内部拆帧。不能只按 DYN 名称或固定总长选解码路线。
- `concatenatedPackets`：没有外层 length prefix 时，连续 UDP 区域由各内部帧的 packet length 字段顺序拆分。
- `trailingZeroPaddingBytes`：允许精确配置 0 或 2 个尾部零字节；配置为 2 时非零尾字节不能冒充 padding。边界全部验证成功后才发布内部帧。
- 已知格式可在载入旧协议时启用相应默认封装；没有内部包长规则的原始流默认不拆。显式配置优先。Protocol Set 按其中协议允许的封装类型合并。

VTM framing 文档列出的既有记录形态包括单独的 182/204 字节帧、`2 + 182 + 182`、`2 + 10 × 86` 和 `182 + 182 + 00 00`；ZLQ 星上记录可从包标识开始，动力学记录带八字节外层。它们说明要用协议模型处理的形态，不代表本轮为每个旧格式都完成了真实数据库回归。

## 固定 VTM 测试覆盖点

`test_datagram_framing.cpp` 是确定性 QTest，使用具备 packet identifier、sequence、packet length 和 payload 模板的测试协议；其中 loopback 例会经真实 `QUdpSocket` 收发。

| 场景 | 固定测试断言 |
|---|---|
| 单个内部帧 | 86、182、204、1024 字节 datagram 各原样形成一帧。 |
| 大端 16 位区域前缀 | 混合 182/204/86 字节帧全部拆出，原始 datagram 的内部偏移为 2、184、388。 |
| 连续内部帧与零填充 | 182 + 204 + 两个零拆成两帧；将尾部零改为非零时作为坏 datagram 路径处理。 |
| 动力学 32 位标记外层 | `FE FE FE FE` + 小端总长，测试 payload 长度 24、84、163、268、524、904、3338；回调收到去外层头后的完整帧并标记 dynamics。 |
| 聚合截断 | 包含完整第一帧和截断第二帧的组合包，不得先发布第一帧；通过拒绝/诊断路径报告整个错误 datagram。 |
| 显式关闭拆分 | 关闭 prefix 与 marker framing 后，两帧聚合输入仍作为一份完整 datagram，不被静默拆开。 |
| 字段规则与 JSON | `frame_bytes` 直接读取完整长度，显式大端设置在规范化后保留；未知 `lengthInterpretation` 校验失败；JSON 编码/解码往返后 `telemetryModel` 一致。 |
| 实时与历史一致性 | 同一 framing 配置下，历史解码与本机 UDP loopback 实时解码得到相同的字段原始值；单帧截断使 History decode 失败并报告长度错误。 |

该测试证明以上构造输入和断言，不等于真实旧数据库全量拆帧验证。VTM 文档另提及 `test_history_target_recovery` 对索引重用后的物理包偏移覆盖；VTSuite 当前处理和测试结果见下节。

## 内部下一帧与完整 UDP 原文

两种保存物语义不同，不能互换：

| 保存项 | 数据边界 | VTM 定义 |
|---|---|---|
| 下一帧导出 | 下一条成功解码的内部完整帧；已移除 `lengthPrefix16` 或 `markerLength32` 外层，不含相邻内部帧。默认名 `telemetry_frame_001.bin`，名称不绑定 dynamics channel。 | “原始帧”指内部帧字节，不等于 UDP datagram 原文。 |
| 历史 `packet.raw` | 完整收到的原始 UDP datagram，包括 length prefix、marker header、同一 datagram 的其他内部帧和允许的尾零。 | 原始记录用于保留接收边界；历史数值按当前协议重解码。 |

VTSuite 本轮 Desktop 已实测 `captureNext` 导出 2 字节内部帧 `6307`；独立 SQLite 记录同时留有 UDP `6407`，下一帧导出为 `6307`。最终停止后的记录检查另确认 packet `6307`、两个 observation block、两个 state-event block、`walBytes=0`。证据见 [遥测插件验证记录](telemetry-validation.md)。当前 UI 文案分别说明“导出下一帧内部报文”和“查看最近 UDP 原始报文”：内部帧提示明确排除长度前缀/外层封装，完整 UDP 由记录路径保留；该文案已在本次最终包 Desktop 演示中实测。历史查询/回放/报表 UI 属于后续数据查询插件，不在本轮范围。

最终 framing 包已在 Desktop 实测：Agent 对 36 字节 datagram 报告 8/11/15 字节三条内部帧（`logicalFrames=3`），M_VALUE=`11`/`VALID`；实际 UDP 1024 字节单帧显示 M_VALUE=`17`，接收/解码/拒绝计数 `1/1/0`；随后混长 datagram 后 M_VALUE=`11`，累计计数 `2/4/0`。`captureNext` 保存 8 字节 `0610000000010300`，与首个内部帧完全相同，不包含 2 字节前缀或后续帧。证据见验证记录的 `framing-desktop-agent.txt`、`framing-desktop-1024.txt/.png`、`framing-desktop-mixed.txt/.png` 和 `framing-desktop-capture.json`。

新 UI 文案及实际提示已明确区分成功解码的内部帧和完整 UDP：下一帧导出只保存内部帧；“查看最近 UDP 原始报文”及录制的 raw packet 保留整个 datagram。

## 当前 VTSuite framing 验证

| 范围 | 结果 | 证据覆盖 |
|---|---|---|
| Native `DatagramFramingTest` | **11 passed、0 failed、0 skipped** | `.local/evidence/tm-framing-final.txt`：无长度规则不切帧、完整单帧与混长聚合、尾零、多个 DYN 长度、坏组合不发布部分帧、显式字节序、禁用 framing、旧动力学规则归一化及保存重载、实时/离线一致。 |
| TM Core 回归 | **7 passed、0 failed、0 skipped** | `.local/evidence/tm-framing-regression.txt`：Set channel 与 live UDP、alias 保留 live 状态和录制、轮询无关的 UDP 更新、精确 UInt64/no-data、raw 与 typed SQLite 记录。 |
| Host/Tools/Native runtime 集成 | **4/4 PASS** | `.local/evidence/framing-runtime-after.log`，对应 `tests/tm-framing-runtime.test.ts`：1024 字节完整帧不被固定 182 字节切错；前缀混长、10×86 和 concat+尾零；JSON 导出/导入/confirm；DYN 24–3338、短 `0618` 帧、零包长拒绝；双 UDP 通道 3 个物理 datagram→3 个逻辑帧、坏组合原子拒绝不消耗 `captureNext`、raw packet 保留完整 UDP、下一帧为内部首帧。 |
| Node 全量回归 | **203/203 PASS**，0 failed、0 skipped | `.local/evidence/framing-node-tests.log`；包含 framing runtime 集成。 |
| Native CTest framing 回归（中间快照） | **13/13 PASS**，54.29 秒 | `.local/evidence/framing-ctest.log` 使用 `-E tm_import_live`，包含 `tm_datagram_framing`。 |
| Native CTest 最终整套 | **14/14 PASS**，172.34 秒 | `.local/evidence/framing-final-ctest.log`，包含两个 `tm_import_live` slots 和 `tm_datagram_framing`。 |
| Node 全量测试 | **203/203 PASS**，0 failed、0 skipped | `.local/evidence/framing-node-tests.log`，包含 framing runtime integration。 |
| Clean Release / 解压 smoke / 离线安装 | clean Release **PASS**；smoke **15/15 PASS**；CLI 安装 `downloaded 0` | `.local/evidence/framing-clean-release.log`、`framing-extracted-smoke.log`、`framing-desktop-install.log`。 |
| 新包 Desktop 混长帧演示 | **PASS** | 36 字节 8/11/15 mixed UDP、1024 字节独立帧、实际下一内部帧导出见上方截图和记录。运行结束停止接收后，最后值 `M_VALUE=11` 留在工作台。 |

移植时还修正了两处行为：已匹配包长字段的非法零长度不能退化成“无长度规则”并发出样本；正式协议保存点必须持久化归一后的 `telemetryModel`。JSON 导出、导入、确认后的长度解释与封装配置回归由 `framing-runtime-after.log` 覆盖。

`.local/evidence/framing-runtime-before.log` 保存修复前的回归：一个完整 1024 字节帧被旧固定 182 字节切片误拆，返回 `DECODE_FAILED`。`.local/evidence/framing-runtime-after.log` 与最终 Desktop 的1024字节单帧演示确认该完整帧现作为一个 logical frame 正常解码。

定向 framing、Node203、Native CTest14、clean Release、解压 smoke、Desktop 离线安装和 `1024 + 8/11/15` 混长 datagram 演示均有通过证据。最终 CTest14 已包含 `tm_import_live` 两个 slots；之前 13-target `-E tm_import_live` 记录是中间快照。唯一尚未完成的要求流程是完全断开 WLAN 后的 DSH 本地工作流；用户许可仍待回复。总体验收进度见 [遥测插件验证记录](telemetry-validation.md)。
