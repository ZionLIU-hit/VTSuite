# Runtime Bundle 安装与维护

适用 DSH Desktop 0.2.1-rc.3，Windows x64。本地功能无需联网；Agent 模型通信仍需要所配置的模型服务。Bundle 不包含 DSH Desktop 安装器。

## 安装和启动

解压 `VTSuite-0.4.0.zip`，运行 README 中的 Install/Start 命令。默认独立 Profile `vtsuite-runtime-telecommand-dev`；安装器拒绝直接更新 desktop/web/tui/headless，避免误改日常环境。新 Profile 初始化为 DSH Web 应用组合；其实际 Windows Host 与 Native Runtime 均在本机执行。本次已在独立 DSH_HOME / Electron user-data-dir 中完成原生 Desktop 安装与验收；日常 Desktop 更新仍需另行明确指定配置与验收。

安装使用本地 TGZ、`--offline --ignore-scripts`，所有正式子插件嵌入同一 TGZ。DSH SDK 从 DSH 安装包解析；目标机不需要开发依赖。没有运行时 EXE 或其版本不匹配时打包失败，不用 Mock 替代。源码重建需要 Qt/CMake/Ninja/MinGW，但安装构建好的包无需这些工具。

只初始化尚不存在的 Profile，已有补丁中的 `catalogPath` 继续有效，未设置的 Profile 使用本机默认型号库。更新同版本本地包时只移除再添加 `@vtsuite/all`。操作前关闭对应 Profile。关联旧 Web/Desktop 的型号库见 [安装说明](installation.md#共用网页端和桌面端的型号库)。

## 组件与生命周期

在 Profile 的 `cordis.patch.yml` 中，统一工作台沿用 `vtsuite-library` 条目。以下示例关闭遥控和遥测通信，重启该 Profile 后生效。若已有该条目，请合并到原有 `config` 中，保留型号库路径等设置。

```yaml
- id: vtsuite-library
  config:
    tcEnabled: false
    tmEnabled: false
```

- `tcEnabled: false` 禁止提交及批准发送请求，并阻止含发令步骤的队列获得执行授权。仍可编辑协议、预览和生成指令、读取 BIN、拒绝待审请求。
- `tmEnabled: false` 禁止启动遥测接收，包括批量启动。仍可离线解码、编辑协议、查询监视和历史数据。
- 任一通信开关关闭时，禁止监听指令镜像。未启用镜像的离线判读可以运行。通信开关不隐藏页面，测试细则、审核、运行台和报告仍可使用。
- 旧 Profile 中 `vtsuite-runtime-host` 的同名通信开关仍生效。旧配置或统一工作台任一处设为 `false`，对应通信就会关闭。显式禁用组件的 `disabled` 设置仍会移除该组件及其依赖方。

- 只启用综合库和型号工作台时不需要 Native 进程。
- 遥控 Host 声明 tc 能力依赖，即使关闭遥控 UI，Agent 工具仍能工作。
- 同 Profile 所有消费者共享 Runtime。消费者释放只移除自己的租约，最后一个释放时安全停止。
- 通信关闭时，受限操作返回 `CAPABILITY_DISABLED`。显式禁用遥控或遥测服务时，请求对应 Core 也会收到该错误。
- Host 正常退出会请求原生 shutdown，保存 SQLite/日志/状态；异常退出显示原因，可从 UI 受控重启。
- 不会自动重发指令。Runtime 在不确定发送窗口恢复为 STATE_UNCERTAIN，需用户核实。

Runtime 固定从 Bundle 的 runtime/vtsuite-runtime.exe 启动，无窗口，认证信息经匿名 stdin 传入。不同 Profile 使用不同 UUID 和本地 IPC 名。每个 Profile 的 vtsuite-runtime-id.json 是进程隔离标识，不是型号数据库。

## 数据位置

综合库 catalogPath 沿用原配置。Runtime 默认状态位于本机 LocalAppData/VTSuite/runtime/profiles/该Profile的UUID，内部按 modelId 保存状态、生成物与事件。日志不写进型号 Git 仓库，不自动清理；原始协议/BIN/OUT 引用保留原位，显式导入复制前展示目标计划。

## 卸载

关闭对应 Profile，然后运行 `Uninstall-VTSuite.ps1 -DshCommand <dsh.cmd> -Profile <隔离Profile名>`。只移除统一 Bundle，保留 Profile 配置、catalog、来源文件、会话、Runtime 事件与生成物。需要恢复时重新安装。若手动在插件页禁用组件，依赖方按缺失服务显示状态。

## 已知边界

旧格式无法原样写回时需要确认转换或导出副本。VTCBIN01 首版导入上限 64MiB，单次容器解码最多 100 条/1MiB；超限明确报错。BIN 完整性核验上限 512MiB，预览/读取为有界范围。DWARF 压缩关闭，与来源 VTC 构建一致；尚未对所有设备固件证明兼容。真实设备发令未验收、默认关闭。干净 Windows 和原生 Electron 的最终证据边界见 runtime-acceptance.md。
