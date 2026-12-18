# VTSuite 切包与标准接口封装核对

2026-12-14 以 VTSuite 本地开发版 `516b90c` 的产品代码为被测对象。对照版本为 VTC 发行目录 `VTC-1.8.0-struct-array-symbols` 中的 ZLQ 插件及 20241113 版主控源码。只核对文件和发送前的完整字节，未启动主控或向任何地址发送 UDP。

| VTSuite 实际输出 | 对照路径 | 逐字节一致 |
| --- | --- | --- |
| 文件切包预览和保存的 BIN | VTC 插件 `split_file` | 308 / 308 包 |
| 标准接口 · 源包 · ZLQ EB90 | VTC 插件 `wrap` | 309 / 309 帧 |
| 标准接口 · 源包 · ZLQ EB90 | 主控文件发送 `PackageDataSendKZBtnIintData` | 309 / 309 帧 |
| 标准接口 · 源包 · DMS EB90 | 主控 `PackageDataSendKZTwo`，RT=17、SA=4、总线和部件号均为 0 | 309 / 309 帧 |

两条主控路径的帧头及校验不同。发送同一源包时，按主控入口选择上表对应的封装。已封装的 BIN 选择“完整报文”，无需外层的源包选择“直发”。本次未检验其他 RT、动力学分帧、其他主控入口或设备执行结果。主控对照覆盖封装，切包对照来自 VTC 插件。

## 切包操作

选择源文件，按 VTC 的三个目的地址预设或填写自定义 HEX，核对起始地址（默认 `00000001`）后开始切包。“保存范围 BIN”按原始包号写入 `文件名-拆包` 子目录，重名时另建 `-2` 等目录，不加入待发区。默认位置为当前型号的指令目录下的 `独立指令/日期`。提供原生目录选择器的桌面端可改选本型号登记的指令目录及其子目录。ZIP、单包下载、加入待发区仍可独立使用。

## 逐字节核对方法

1. 按零基下标 `i` 生成字节 `(31*i + 7) % 256`，文件长度依次为 1、227、228、229、456、457、994、995、65537 字节。目的地址为 `0404`，起始地址为 `01020304`。VTSuite 调用 `planSplit`、`splitPage` 预览，调用 `transferSplitRange`、`storeSplitRange` 在临时型号目录实际保存。逐包核对文件名、预览和落盘字节。每包 256 字节，最多 228 字节有效数据。
2. 在这 308 个 BIN 前加入下方示例源包。将 309 个输入依次交给 VTSuite Release 版原生核心 `TcService`，登记源包并调用 `tc.send.prepare` 和测试细则的 `previewForTesting`。检查两者的源包和完整帧，分别为 12 → 44 字节及 256 → 288 字节。请求停在 `PENDING_AUTH`，任何调用数据报写入器的行为都会使测试失败。
3. 对照值来自发行目录 `installed_plugins/zlq.injection/service.py` 的 `split_file`、`wrap` 与主控 `com.sunwise.utils/ByteUtil.cs` 中单独编译的两个 C# 静态方法。VTC 发行版 DLL 未加载。主控入参沿用以下调用。

- `SunwiseSendFile.xaml.cs` 的文件发送路径先拼接 `00 11 04` 和文件内容，再调用 `PackageDataSendKZBtnIintData(data, 0, 0, 0, 0, 0, 5459, 1, 1, 32, 0)`。
- `SunwiseBjTestControlKZ.xaml.cs` 的另一条路径调用 `PackageDataSendKZTwo(data, 0, rt, 4, 0, 0, 0, 1, 1, 5459, 32)`。本次固定 `rt=17`，直接传入同一源包。

示例输入为 `16 01 C0 00 00 05 00 03 00 01 01 05`。两种输出均为 44 字节，下表按零基偏移列出差异。

| 偏移 | ZLQ / 主控文件 | DMS / 主控 KZTwo |
| --- | --- | --- |
| 8–19 | `00 00 00 00 01 00 00 00 01 00 00 00` | `AA 00 01 00 00 00 01 00 00 00 00 00` |
| 40–43 | `9F 04 00 00` | `49 05 00 00` |

## 离线复测

仓库根目录安装依赖后，执行 `node --import tsx --test tests/zlq-wire-parity.test.ts` 可复测切包。复测原生封装时使用项目的 Qt、CMake 与 Ninja 环境，确保可加载 Qt SQLite 驱动，执行以下 PowerShell 命令。

```powershell
cmake -S tests/zlq-parity -B .local/wire-test -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build .local/wire-test --target vtsuite_wire_preview
$env:VTSUITE_WIRE_PROBE = (Resolve-Path .local/wire-test/vtsuite_wire_preview.exe).Path
node --import tsx --test tests/zlq-wire-parity.test.ts
```

测试用例内保存三组独立对照数据按上述顺序拼接后的 SHA-256。要定位具体差异，可额外将 `VTSUITE_WIRE_REFERENCE` 指向外部参考 JSON 文件。其顶层为 309 行数组，每行依次存放源包、ZLQ 完整帧、DMS 完整帧的小写连续 HEX 字符串。本次使用了逐行比对和摘要两种检查。对照软件、型号数据和历史 BIN 均无需写入仓库。
