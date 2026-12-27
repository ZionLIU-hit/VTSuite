# Windows 安装与开发

Windows 安装包支持 DSH **0.2.1-rc.3** 和 **0.2.2-rc.5**。安装包包含 VTSuite Native Runtime、依赖和 DSH 插件，目标机需要已安装的 DSH。

## 独立便携版（Windows x64）

将便携 ZIP 完整解压到可写的短路径，双击 VT/VTSuite.exe。便携版自带 DSH Desktop 0.2.1-rc.3，使用独立的 data 目录和空白型号库，不接管日用 DSH 的桌面协议。独立窗口使用系统 WebView2 Runtime。首次启动默认关闭遥测接收与遥控发送。

从“应用 → 退出”或托盘退出时，便携宿主先处理尚未保存的遥测页面，再关闭工作台和后台服务。可选择保存、放弃或取消。请先处理其他编辑草稿。此退出顺序依赖随包的宿主，下面的插件更新入口不会替换日用 DSH 的宿主。

开发机离线构建使用已有的 DSH 0.2.1-rc.3 文件和 Python 3.12 以上版本。先按本文的构建说明生成 Release Bundle，再指定尚未创建的输出目录。

~~~powershell
python -B scripts/desktop/portable.py 'D:\DSH' artifacts/vtsuite-all-0.6.2.tgz release/VT --zip release/VTSuite-portable.zip
~~~

## 更新现有 Desktop

1. 完整解压 `VTSuite-Desktop-<提交号>.zip`。退出 DeepSeek Harness、VTSuite 独立窗口及后台 Runtime。
2. 双击 `Update-VTSuite-Desktop.cmd`。它从压缩包临时提取私有 Python，只处理 `DSH_HOME\profiles\desktop`（默认 `%USERPROFILE%\.dsh\profiles\desktop`）中已有的 VTSuite。无需联网、管理员权限、系统 Python 或 pnpm 安装。
3. 确认提示的 UI 修订号。重新打开 DSH，检查原型号库、页面和个人配置。软件版本相同仍应核对实际修订号。安装目录中 `desktop-ui-build.json` 的 `sourceRevision` 必须与 `runtime/build-info.json` 一致。

此入口适用于通过本地 TGZ 安装、使用实体 `node_modules/@vtsuite/all` 目录的 Desktop。原有的 12 个插件随聚合包一起切换到统一工作台。非标准锁文件、工作区链接、手工改过的受检文件会使更新停止。请保留原目录，不要手工拆除链接。更新器不改写 Web 配置、型号库、会话、其他插件和 `cordis.patch.yml`。首次安装或更新独立开发 Profile 请使用下一节的安装入口。

更新器在 Desktop Profile 的 `.vtsuite-updates` 中缓存带唯一标识的安装包、上一版软件和包管理记录。请保留该目录。需要退回上一次更新前的版本时，关闭 DSH，在解压目录执行以下命令。

```powershell
.\Update-VTSuite-Desktop.cmd -Rollback
```

若文件被占用，解除占用后重试。检测到未完成事务时先恢复原版。恢复期间中断仍可再次执行回滚命令。若提示包管理记录已被其他操作更改，保留备份并核对变更，避免覆盖后续安装。

## 双击安装

完整解压 ZIP，再双击 `Install-VTSuite.cmd`。安装器会查找已安装的 DSH。若弹出选择框，请选 `DeepSeek Harness.exe` 或 `resources\runtime\cli\bin\dsh.cmd`。安装完成后会打开专用工作区。之后双击 `Start-VTSuite.cmd`。

用普通用户权限运行即可。双击入口为本次脚本进程设置执行策略。在更新已安装的版本前，请关闭 VTSuite 专用 Profile 的窗口及其启动终端。

## 指定既有 Profile

默认使用 `vtsuite-runtime-telecommand-dev`。指定其他已有 Profile 时可使用下面的参数。若 DSH 无法自动找到，还可以提供 `-DshCommand`。

```powershell
.\Install-VTSuite.ps1 -Profile vtsuite-model-workspace-dev -Launch
```

安装脚本只初始化不存在的专用开发 Profile，不接受 desktop/web/tui/headless 作为目标。Bundle 安装由官方 `dsh plugin` 执行。首次安装默认使用本机型号库 `%LOCALAPPDATA%\VTSuite\library\catalog.json`。升级沿用已显式设置的 `catalogPath`。开发或验收需要隔离数据时，传入 `-CatalogPath` 指定独立的绝对文件路径。

## 共用网页端和桌面端的型号库

同一 Windows 用户下，采用默认型号库且已更新到本包的两个 DSH Profile 可以直接共享型号。早期版本为专用网页 Profile 配过独立型号库。两个 Profile 仍使用旧路径时，重启会分别读回各自的文件。

1. 将两个 Profile 的 VTSuite 更新到本包，然后关闭两端的 DSH。
2. 双击 `Share-VTSuiteCatalog.cmd`，选取要继续使用的 `catalog.json` 并确认。工具会为 Desktop 与默认 VTSuite 网页 Profile 设置同一个路径，备份原 Profile 设置并保留原型号库文件。
3. 重新启动两端。在一端新增或修改型号后，另一端打开的型号库会自动刷新。将鼠标移到「综合库 / 型号」上可查看当前使用的登记文件。

如果两份旧库各有记录，请先决定以哪份为准。共用设置只引用所选文件，未选中的库仍可通过再次选择访问。自定义 Profile 可通过 `Share-VTSuiteCatalog.ps1 -Profile <名称数组> -CatalogPath <文件绝对路径>` 关联。操作使用同一个 Windows 账户与 DSH Home，连接其他机器的网页端由远端 Host 决定其型号库。

型号登记和 DSH 原生工作区有各自的刷新机制。若另一端刚新建型号，已运行的 DSH 有时需要重启才能把新工作区加到原生会话列表。型号库会先显示新型号及其资料。

也可以手动安装：

```powershell
# 仅当专用 Profile 尚不存在时使用 from-default-profile；已有 Profile 不要执行此行。
& $dsh --profile vtsuite-model-workspace-dev --from-default-profile web --dump-config
& $dsh plugin --profile vtsuite-model-workspace-dev add '<包目录>\vtsuite-all-0.6.2.tgz'
& $dsh --profile vtsuite-model-workspace-dev --dump-config
& $dsh --profile vtsuite-model-workspace-dev
```

手动开发需要隔离型号数据时，可在该 Profile 的 `cordis.patch.yml` 设置独立登记文件：

```yaml
- id: vtsuite-library
  config:
    catalogPath: !!js "process.env.LOCALAPPDATA + '/VTSuite/profiles/vtsuite-model-workspace-dev/catalog.json'"
```

不要在 `!!js` 表达式中调用 `require`：本机当前版本表达式上下文没有这个函数。相对插件入口不需要手写绝对路径，Bundle 的 `dsh.bundle.patch` 会让 DSH 正确解析。

Profile 插件和补丁默认位于 `%USERPROFILE%\.dsh\profiles\<profile>`，`DSH_HOME` 可改变 DSH 根目录。登录使用现有 DSH 账号，安装脚本不复制或打印凭证。

源码开发只在独立 worktree 中进行：

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm pack:bundle
```

`test` 会先构建，因此测试的是本次生成的 Library 产物。发布前使用干净提交，并将环境变量 `VTSUITE_PREVIOUS_DESKTOP_MANIFEST` 指向上一版解压目录的 `desktop-ui-update.json`，以继承旧版校验记录。`pack:bundle` 同时生成 `artifacts/vtsuite-all-0.6.2.tgz`、`artifacts/VTSuite-0.6.2-testing-setup.zip` 与 `release/VTSuite-Desktop-<提交号>.zip`。在新解压目录执行 `Update-VTSuite-Desktop.cmd -CheckPackage` 可离线核对 UI、运行时和清单，不改动任何 Profile。

更新：停止这个开发 Profile，重新构建/取得新版包，再运行安装脚本。脚本通过官方插件命令先移除旧 `@vtsuite/all` 再添加新 tarball，避免同版本同路径包仍被 pnpm 缓存；catalog 和其他插件不受影响。手动更新也应 remove 后再 add。之后重启 Profile。

VTSuite 启用时使用自己的侧栏。要在保留安装的情况下停用整套插件，可关闭当前 Profile，从解压目录运行下面的命令。省略 `--patch` 后按原方式启动即可重新启用。

```powershell
dsh --profile vtsuite-runtime-telecommand-dev --patch .\patches\vtsuite-disabled.yml
```

停用补丁会关闭 VTSuite 的界面与 Host，并启用 DSH 原生侧栏。卸载 Bundle 后直接重启 Profile 即可回到原生侧栏。

关闭安装时使用的 Profile，从解压目录运行 `Uninstall-VTSuite.ps1 -Profile <profile>`，随后重新启动该 Profile。卸载器撤销安装器记录的综合库路径设置；型号文件和 Catalog 资料可供后续重新安装使用。

官方参考（运行接口以本机安装源码为准）：

- [工具开发](https://github.com/deepseek-ai/deepseek-harness/blob/22ddee3792402c3e70ec5f86a63c3e3e895a2f60/docs/user/develop/basic/tool.zh.md)
- [插件发布](https://github.com/deepseek-ai/deepseek-harness/blob/22ddee3792402c3e70ec5f86a63c3e3e895a2f60/docs/user/develop/basic/publish.zh.md)
- [Native command](https://github.com/deepseek-ai/deepseek-harness/blob/22ddee3792402c3e70ec5f86a63c3e3e895a2f60/packages/util/native-command/README.zh.md)

用户给定文档提交不是当前 Desktop 版本的保证。开发时核对了本机 0.2.1-rc.3 的 ToolRuntime、参数 schema、Bundle composition、CLI 和原生路径 API。历史 Web 0.2.0-rc.2 不作为本版兼容承诺。

历史版本通过 `pnpm link` 安装的开发工作区使用目录链接。更新此类工作区前应先核对实际加载路径和 workspace overrides，详见 [工作区整合说明](model-workspace.md)。
