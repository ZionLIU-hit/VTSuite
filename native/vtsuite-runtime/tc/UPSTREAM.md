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
