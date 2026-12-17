# VTSuite Desktop 插件窗口

Windows x64 版由 DSH 宿主启动 VTSuite.Panel.exe。每个分离插件对应一个 WinForms 顶层窗口，内嵌系统 WebView2 运行时。客户端通过宿主管理的独占窗口记录和现有 DSH 会话工作。网页版在用户手势期间预留同源弹窗，复用当前浏览器的登录状态。

## 构建

1. 准备 Windows x64、.NET Framework 4.8、本机 WebView2 Runtime 和项目的 Node 依赖。
2. 将官方 NuGet 包 [Microsoft.Web.WebView2 1.0.2365.46](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.2365.46) 解压至工作树的 `.local/webview2-sdk`，或将 `VTSUITE_WEBVIEW2_SDK` 指向解压目录。本次构建所用包的 SHA256 为 `1B0146D842344B8462520FB38AD8EFF46E52031C19B955376C227BEC619FAEFD`。
3. 执行 `node scripts/build.mjs --panel`。确认 library-ui 的 `dist/panel` 包含 EXE、三个 DLL、LICENSE.txt 和 NOTICE.txt。发放桌面版时需要一同打包这六个文件。终端用户无需安装编译器或 SDK。

## 验收

在隔离的模拟型号中验证图标拖出、拖回、Esc 取消和右键分离。桌面版应出现 VTSuite 子窗口，网页版应在当前浏览器弹出同源窗口。确认重复操作仅定位一个实例，切换型号时两窗一致，草稿阻止关闭，正常移回后主窗接管。再用实际双屏复核不同 DPI 下的落点和最小化恢复。不要使用现场型号或发送真实指令。
