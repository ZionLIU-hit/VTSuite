# TC Core 来源

来自 ZionLIU-hit/Vibe-Testing 的 `293db5c50d8fbe98d73911e1f56af7cb407313e4`，目录 `Software/VTController_1.1/src`。

保留 `vtc` 命名空间以便逐函数比较。编码器、反解器、字段定义、内存命令生成、ELF/DWARF、协议 XML/JSON 与 DOCX 导出算法直接复用。

本地解耦：

- CommandCore 删除 AuditHistory、CommandService、旧 send/writeUdpDatagram 和配置文件入口；不迁移忽略 approved 的发送逻辑。
- CommandCatalog 删除四个序列资源 CRUD 方法。
- ProtocolService 删除 sequenceDirectory 参数及协议改名后的旧序列引用重写。
- CommandSetService 的 listManagedBinWorkset 仅查询 QFileInfo，不读 payload、不计算 SHA；结果明确 integrity_state=not_verified。按需 read/verify 负责真实性校验。
- 新 Runtime 管理器、资源范围、授权、发送与事件存储位于 src，不在协议算法中复制实现。
- 新增显式 `definition_default` 定义字段，保留普通实例 input_value 不序列化的原约定；只对该显式默认值调用已有标量校验。
- MemorySymbolService 增加明确的按地址操作入口，没有伪造 FirmwareIdentity；复用已有写入 cell 分组、下卸范围合并和拆包规则。

第三方 libdwarf 2.3.3 源码、上游说明及许可见 ../third_party/libdwarf。沿用 VTC 的无压缩 DWARF 构建方式；不是引入旧 VTC 可执行程序。

协议库工作流修复：允许显式空 commands 库；整库保存保留 categories 与库元数据。DOCX 导出模板复用相同固定提交中的 resources/upstream_protocol_template.docx，并通过 Qt Resource 编译入 TC Core，避免目标机依赖旧 VTC 目录。

CommandSetService::prepareImport 接受由 Runtime 完成型号范围检查的文件清单，继续使用原目录相对路径、分类和导入事务逻辑；避免直接遍历越界链接，同时保留不同子目录下同名 BIN 的独立计划与目标路径。

Runtime 对显式设置为“未确认”的来源，在复制导入计划和结果中保留该内容语义；未配置时沿用 VTC 原有默认规则。旧 VTC 内部 manual-bin 默认值与编码、解析及 UDP 封装算法不变。

解析结果业务参数展示复用同一来源提交的 `app/CommandParameterPresentation.h`，逐参数沿用 `formatCommandParameterRows()` 的值、查表和单位格式，以及 `formatCommandParameterClipboard()` 的复制格式。该 QtCore-only 头文件原样放入 `tc/presentation/`；Runtime 只在 `TcCommands::withProtocolRemarks` 生成展示字段，不修改解析结果、匹配状态或编解码算法。

0.5.0 增量参考：`6e048dd6351e7c01ceadb95cf267a727801713e2`（`codex/integration/vt-vtm-vtc-fixes-20261029`）。按固定源码迁入 tw2/zlq 的角色字段、bit-field 布局、CCSDS/PUS 编解码、源包总长减7的长度、校验配置与可发送状态、ELF32 BE/SPARC 与 DW_OP_addr 目标端序。VTSuite 保留自己的模型资源边界、CommandValueStore、Native 最终发送门禁、IPC、事件与配置存储；不迁入旧序列、旧 send 调用、配置目录、服务或可执行文件，没有自动同步或跨仓库运行依赖。SPARC 当前通过合成 DWARF2 ELF fixture 与原生大端标量写入测试，不代表真实 BM3883 工程固件验收。
