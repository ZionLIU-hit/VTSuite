# Oracle 历史查询

在 DSH 左侧打开「历史查询」。独立工位可以直接选择数据库里的 VTM 共享录制或旧 TDM 试验。也可从遥测右键加入待选变量，或从监视事件详情带入证据。

## Windows 工位配置

1. 随包的 `plugins/sqldrivers/qsqlodbc.dll` 是 Qt 的 ODBC 插件。请按现场版本安装 Oracle **x64 Instant Client Basic 和 ODBC**，并在 Windows「ODBC 数据源（64 位）」登记 DSN。[Oracle 驱动安装指南](https://docs.oracle.com/en/database/oracle/oracle-database/26/odbcd/getting-started.html)
2. 在「历史查询 → 数据源设置」输入 DSN、只读账号和密码。TDM 归档时区填存档设备的 IANA 时区，例如 `Asia/Shanghai`。DSN、账号和归档时区按当前型号或独立工位保存。密码在当前 DSH Host 会话内有效，重启后需重新输入。
3. 点击「检测」，分别查看 Qt QODBC、Oracle x64 驱动和 DSN、Oracle 登录、VTM 读权限、TDM 表与工程值接口的状态。Qt 插件能装载与 Oracle 登录成功是两项独立的检查。[Qt ODBC 驱动说明](https://doc.qt.io/qt-6/sql-driver.html)

VTM 归档需要已有历史表的读取权限。旧 TDM 只需对应试验目录和数据表，读取工程值还需要 `P_GET_CHANNEL_L3_XCP` 与所用 LOB 接口的权限。普通查询使用既有归档和只读账号。

## 查询与导出

选择记录或试验后，可用归档参数目录搜索、跨包选择变量并设置本机显示的接收时间。输入结束时间精确到秒时，覆盖该秒内的样本。事件带入的精确边界随草稿保留，执行查询前可检查条件。

「数据查询」和「图像查询」创建独立结果标签。每个标签绑定查询时的归档范围和提交上界。翻页、绘图、原包详情、导出和报告均引用同一个结果。实时追加的数据可通过重新查询纳入。CSV/XLSX 导出按完整原始查询读取数据，纳秒和 64 位数保留精确文本。DOCX 报告使用同一查询范围并带入数据预览及可用的图像。

文件保存到当前型号主目录下的 `历史查询` 文件夹。无型号时显示独立工位在当前 DSH Profile 下的保存位置。

## 现场验收

本机开发用空 DSN 和合成数据验证。现场分别验收原生 VTM 和旧 TDM 的登录权限、跨组目录、历史表值、同纳秒原包定位、正在追加时的查询边界，以及三天宽窗口的首次查询、缩放和导出耗时。历史回放属于后续范围。
