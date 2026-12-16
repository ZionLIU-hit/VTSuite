import assert from 'node:assert/strict';
import test from 'node:test';
import { filterPresets, presetOptions } from '../packages/vtsuite-telecommand-ui/src/preset-choice.js';

test('preset search accepts names, displayed aliases, raw IDs and combined terms without changing selection identity', () => {
  const members = [
    { name: '示例甲', command_id: 'SW_EXAMPLE_0000_1234ABCD' },
    { name: '示例乙', command_id: 'SW_EXAMPLE_0000_87654321' },
  ];
  const options = presetOptions(members, false);
  const ids = (q: string) => filterPresets(options, q).map(o => o.id);
  assert.equal(options[0].label, '示例甲');
  assert.deepEqual(ids(' 甲 zlq_1234abcd  '), [members[0].command_id]);
  assert.deepEqual(ids('sw_example_0000_87654'), [members[1].command_id]);
  assert.deepEqual(ids('乙 1234'), []);
  assert.equal(filterPresets(options, ''), options);
  assert.match(presetOptions(members, true)[0].label, /ZLQ_1234ABCD/);
  assert.match(presetOptions(members.map(row => ({ ...row, name: '重名' })), false)[0].label, /ZLQ_1234ABCD/);
});
