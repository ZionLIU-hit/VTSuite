import assert from 'node:assert/strict';
import test from 'node:test';
import { displayCommandCode } from '../packages/vtsuite-telecommand-ui/src/bin-identity.js';
import { draftSummary } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { loadCommands, loadCommandFiles, type CommandRead } from '../packages/vtsuite-testing-ui/src/command-options.js';

const commandId = 'SW_123456789ABCDEF0';
const node = 'VXWORK';
test('only indexed SW codes have a ZLQ display alias and B numbers keep their padding', () => {
  assert.equal(displayCommandCode(commandId, node), 'ZLQ_9ABCDEF0');
  assert.equal(displayCommandCode(commandId, node, false), 'ZLQ_123456789ABCDEF0');
  assert.equal(displayCommandCode('SW_9ABCDEF0', node), 'ZLQ_9ABCDEF0');
  assert.equal(displayCommandCode('SW_XLSX_2', node), 'ZLQ_XLSX_2');
  assert.equal(displayCommandCode('0002', node), '0002');
  assert.equal(displayCommandCode('002', node), '002');
  assert.equal(displayCommandCode('SW_XLSX_MENU_0002', node), '0002');
  assert.equal(displayCommandCode('SW_CUSTOM', undefined), 'SW_CUSTOM');
  assert.equal(displayCommandCode('TC_01', node), 'TC_01');
});

test('protocol search accepts short and full ZLQ aliases, preserving exact source IDs', () => {
  const commands = [{ command_id:commandId, name:'示例', metadata:{sunwise_control:{node}} },
    {command_id:'SW_LOCAL', name:'示例'}];
  for (const query of ['zlq 示', 'ZLQ_9ABCDEF0', 'ZLQ_123456789abcdef0', commandId]) {
    const result = draftSummary(commands, query);
    assert.equal(result.length,1);
    assert.equal(result[0].command_id, commandId);
    assert.equal(result[0].vtcNode,node);
  }
  assert.equal(draftSummary(commands, 'zlq_local').length,0);
});

test('testing authoring shows the same ZLQ labels without changing protocol and BIN selections', async () => {
  const read: CommandRead = async method => method === 'tc.command.list'
    ? { commands:[{command_id:commandId, name:'示例', vtcNode:node}] }
    : method === 'tc.bin.list' ? { items:[
      {resourceId:'bin1',metadata:{commandCode:'SW_9ABCDEF0', commandName:'示例',vtcNode:node}},
      {resourceId:'bin2',metadata:{commandCode:'001',commandName:'样例',vtcNode:node}},
    ] } : { protocols:[] };
  const commands = await loadCommands(read, 'p');
  const {bins} = await loadCommandFiles(read);
  assert.equal(commands[0].id,commandId);
  assert.equal(commands[0].label,'ZLQ_9ABCDEF0 示例');
  assert.equal(bins[0].id,'bin1');
  assert.equal(bins[0].label,commands[0].label);
  assert.equal(bins[1].label,'001 样例');
});
