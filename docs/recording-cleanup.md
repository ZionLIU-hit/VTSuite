# 步骤配置与空录制验收

退出 DSH 后运行同目录的 `Update-VTSuite-Desktop.cmd`，保留更新目录。重新打开后核对插件版本中的 `sourceRevision` 与同目录 `desktop-ui-update.json` 一致。

## 步骤配置

在测试细则中编辑发令步，选择遥测条件。宽面板中，触发方式、条件满足后延时、等待上限共用一行。下方每行编辑一条普通判据，区间显示上下限，近似相等显示容差。指令来源、目标通道、遥控协议和协议指令共用一行。面板变窄时自动换行。报告设置、编码预览和高级设置仍可展开。

## 数据记录

连接遥测沿用原有自动记录。每组文件共用一个会话编号。`.protocol.json` 保存解码协议快照，`.sqlite` 保存原始报文，`.observations-v2` 保存派生观测。`-wal` 可能含尚未合并的数据，`-shm` 用于并发访问，`.writer.lock` 标识写入进程。接收期间出现这些文件属于正常行为，请勿单独删除。

最后一个接收通道断开、停止自动记录或正常关闭时，清理已确认没有报文、拒收、写入故障和观测的空自动录制。新建的手动录制即使为空也保留。

启动或切换型号时，工作台仅检查已登记的本地试验数据目录及 database。只有确认是本机已退出的 VTSuite 写进程才会回收失效锁。有数据的录制保留文件。旧版未标记手动和自动，异常中断且有失效锁的旧空库按相同的空库校验处理。正常关闭的旧库不批量清理。资源树隐藏“数据”根目录下成对出现的会话库与快照，保留普通资料和数据库目录。

## 交给 Codex 的复验步骤

1. 在独立 worktree 和隔离型号中复验。禁止对现场文件强制解锁或按扩展名批量删除，禁止向设备发令。
2. 将同一编辑面板从 1040 像素缩窄到 320 像素，检查区间、公式、分支、同名遥测选择和移除按钮。保存再打开，确认判据、数值与报告选项不变。
3. 离线执行 `test_tm_core.exe emptyAutomaticRecordingLifecycle staleRecordingRecovery recordsFormalRawAndTypedUInt64InRecordingFamily`。空自动录制应清理，手动录制、有数据的库、活动锁和异机锁应保留。重复启动不得修改有效记录。
4. 执行 `node --import tsx --test tests/testing-step-layout.test.ts tests/tm-recording-recovery.test.ts tests/library-recording-tree.test.ts tests/recording-layout.test.ts`。复核历史查询、资源树计数和普通文件可见性。
5. 在可用的 DSH 本机通信和隔离 UDP 回环环境复核连接、停止、历史查库及报告预览。仅在有报文的会话验证曲线，不能以空录制推断报告出图是否正常。
