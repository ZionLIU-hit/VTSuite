import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
const baseline = '625fbeac7df7fe7cc7ca69290d8dfbef1a779ebb';
const inherited = 'ecdaabeffbb2698210f5e836ad7619748d3166d7';
const servicePath = 'packages/vtsuite-telecommand/src/service.ts', toolsPath = 'packages/vtsuite-telecommand/src/tools.ts';
const git = (sha, file) => execFileSync('git', ['show', `${sha}:${file}`], { encoding: 'utf8', windowsHide: true });
const methods = source => [...source.slice(source.indexOf('const api = new Set(['), source.indexOf('].map(')).matchAll(/'([^']+)'/g)].map(m => 'tc.' + m[1]);
const names = source => [...source.matchAll(/\btool\('([^']+)'/g)].map(m => m[1]);
const baseMethods = methods(git(baseline, servicePath)), priorMethods = methods(git(inherited, servicePath)), currentMethods = methods(await readFile(servicePath, 'utf8'));
const baseTools = names(git(baseline, toolsPath)), currentTools = names(await readFile(toolsPath, 'utf8'));
const mapping = {
  protocol_list: ['tc.protocol.list'], protocol_describe: ['tc.protocol.describe', 'tc.protocol.open'],
  command_search: ['tc.command.search'], command_describe: ['tc.command.describe'], command_preview: ['tc.command.preview'], command_generate: ['tc.command.generate'],
  bin_list: ['tc.bin.list'], bin_describe: ['tc.bin.describe'], bin_read: ['tc.bin.read'], bin_verify: ['tc.bin.verify'], bin_metadata: ['tc.bin.metadata.get', 'tc.bin.metadata.update'], bin_decode: ['tc.bin.decode'],
  symbol_search: ['tc.symbol.search'], memory_preview: ['tc.memory.write.preview', 'tc.memory.dump.preview'],
  event_query: ['event.query'], runtime_status: ['Host status → runtime.health/version'],
  interface: ['tc.interface.list', 'tc.interface.describe', 'tc.interface.check', 'tc.interface.update'], send_prepare: ['tc.send.prepare'], send_confirm: ['tc.send.confirm'], command_abort: ['tc.command.abort'],
  command_prepare_by_name: ['tc.command.search', 'tc.command.describe', 'tc.command.preview'],
  memory_generate: ['tc.memory.write.generate', 'tc.memory.dump.generate'],
  protocol_edit_propose: ['tc.protocol.describe', 'tc.command.describe', 'tc.protocol.patch.begin', 'tc.protocol.patch.append', 'tc.protocol.patch.cancel', 'tc.protocol.validate'],
  protocol_edit_apply: ['DSH approval.request', 'tc.protocol.describe', 'tc.protocol.patch.begin', 'tc.protocol.patch.append', 'tc.protocol.patch.cancel', 'tc.protocol.update'],
  send_status: ['tc.command.status'], event_describe: ['event.describe'],
};
if (baseMethods.length !== 73 || baseTools.length !== 20 || currentMethods.length !== 79 || currentTools.length !== 25) throw Error('API/tool inventory changed: update the reviewed mapping.');
if (currentTools.some(name => !mapping[name])) throw Error('Missing tool mapping.');
const nativeSource = method => {
  if (method.startsWith('tc.protocol.') || method.startsWith('tc.command.inputs.')) return 'TcService.cpp';
  if (method.startsWith('tc.interface.') || method.startsWith('tc.send.') || ['tc.command.send', 'tc.command.status', 'tc.command.abort', 'tc.bin.send', 'tc.artifact.send'].includes(method)) return 'TcSend.cpp';
  if (method.startsWith('tc.command.')) return 'TcCommands.cpp';
  if (method.startsWith('tc.bin.') || method.startsWith('tc.artifact.')) return 'TcBins.cpp';
  return 'TcMemory.cpp';
};
const origin = method => baseMethods.includes(method) ? '已有（固定基线）' : priorMethods.includes(method) ? '已有（后续修复）' : '本轮增加（复用 values 存储）';
const APIrows = currentMethods.map((method, index) => {
  const tools = currentTools.filter(name => mapping[name].includes(method)).map(name => '`' + name + '`').join('、');
  const status = method === 'tc.send.confirm' ? 'Native 已有；仅操作者通道' : method.startsWith('tc.command.inputs.') || method.startsWith('tc.command.values.') ? '已有实现；GUI 专用，不暴露 Agent' : '已有实现（源码核对）';
  return `| ${index + 1} | \`${method}\` | ${origin(method)} | ${nativeSource(method)}；${status} | ${tools || '—（UI/Host API，无直接 Agent Tool）'} |`;
});
const allTools = [...baseTools, ...currentTools.filter(name => !baseTools.includes(name))];
const toolRows = allTools.map((name, i) => `| ${i + 1} | \`vtsuite_tc_${name}\` | ${mapping[name].map(m => '`' + m + '`').join('、')} | ${!currentTools.includes(name) ? '原有；本轮从普通 Agent 注册移除，Native/操作者通道保留' : baseTools.includes(name) ? '原有；保留' : '基线缺失；本轮新增'} |`);
const library = names(await readFile('packages/vtsuite-library/src/tools/index.ts', 'utf8'));
if (library.length !== 11) throw Error('Original library tool count changed.');
const libraryMappings = {
  model_create: 'Catalog.create / Project.initialize', model_list: 'Catalog.load（型号过滤）', model_update: 'Catalog.updateModel',
  source_register: 'Catalog.register', source_list: 'Catalog.load / sourceRoot', source_update: 'Catalog.updateSource', source_unregister: 'Catalog.unregister',
  resource_search: 'ResourceSearchService.search', resource_read: 'ResourceReaderService.read', resource_locate: 'NativeFileService.locate', resource_open: 'NativeFileService.open',
};
const body = `# VTC API / Agent Tool 逐项核对

固定核对基线：\`${baseline}\`。本轮实际开发起点：\`${inherited}\`（远端最新可用修复分支 \`codex/fix/vtsuite-vtc-exact-interactions\`）；不覆盖其 81 个文件的后续修复。

固定基线为 **${baseMethods.length} 个 tc.* 转发 API / ${baseTools.length} 个遥控 Tools / 11 个综合库 Tools**。实际起点已有 **${priorMethods.length} 个 tc.* API**，多出的三个是 \`command.values.get/update/clear\`。本轮为用户指定名称增加 \`command.inputs.get/put/clear\`，Native 转发到同一 CommandValueStore；因此当前 **${currentMethods.length} 个 tc.* API / ${currentTools.length} 个默认遥控 Tools / 11 个综合库 Tools**。

六个新工具均为 Host 组合现有 API，不增加第二套编码、内存、型号或会话实现。\`runtime_status\` 是 Host 组合健康/版本调用；\`event.query/describe\` 属公共事件服务，不冒称为 tc.* 原生接口。20 个原工具中 \`send_confirm\` 不再注册给普通 Agent；Native 审核入口与现有 UI 操作者通道仍在。

下表“已有实现”表示按对应分发和处理器逐项核对源码，不表示逐一运行了 79 个 API。本轮执行证据与未验证事项见 [专项报告](tc-agent-api-validation.md)。

## tc.* API（逐项）

| # | API | 相对基线状态 | Native 实现及调用边界 | 默认 Agent Tool（省略 vtsuite_tc_ 前缀） |
| --- | --- | --- | --- | --- |
${APIrows.join('\n')}

\`artifact\` API 在 TcBins.cpp 的 artifact 分发中实现。生成后的 Catalog 登记及 \`bin.workset.openFile\` / \`bin.metadata.update\` 由 Host 公共生成后处理复用，没有再造一条 Agent 资料路径。

## 遥控 Agent Tools（原 20 项 + 本轮 6 项）

| # | 工具 | 实际 API / 调用链 | 状态 |
| --- | --- | --- | --- |
${toolRows.join('\n')}

## 原综合库 Tools（逐项，均保留）

| # | 工具 | 既有业务服务 | 本轮状态 |
| --- | --- | --- | --- |
${library.map((name, i) => `| ${i + 1} | \`vtsuite_${name}\` | ${libraryMappings[name]} | 已有；实现未修改 |`).join('\n')}

## 尚无直接 Agent Tool 的接口

未逐个开放协议整库文件 CRUD、BIN 工作集/导入/导出、固件选择、artifact 全系列和接口人工审核工具。这些 Native/GUI 能力继续存在；本轮优先复用组合工作流。尤其 \`command.inputs.*\` 为 GUI 最近输入，\`send.confirm\` 和真实目标修改属于操作者权限，缺少普通 Agent 包装是明确的权限边界。BM3883/SPARC big-endian a.out 没有本轮真实样本验收，不宣称支持。
`;
await writeFile('docs/tc-api-tool-audit.md', body);
console.log(JSON.stringify({ baselineAPIs: baseMethods.length, inheritedAPIs: priorMethods.length, currentAPIs: currentMethods.length, originalTools: baseTools.length, currentTools: currentTools.length, libraryTools: library.length }));
