import test from 'node:test';
import assert from 'node:assert/strict';
import {protocolFilename} from '../packages/vtsuite-telecommand-ui/src/protocol-filename.js';

test('protocol names accept a bare name or a pasted filename and write exactly one JSON suffix', () => {
  for (const input of ['Ztest1', 'Ztest1.json', 'Ztest1.JSON', ' Ztest1.JsOn.json ', 'Ztest1.json .JSON']) {
    assert.equal(protocolFilename(input), 'Ztest1.json');
    assert.equal(protocolFilename(protocolFilename(input)), 'Ztest1.json');
  }
  assert.equal(protocolFilename('测试库 v1.2'), '测试库 v1.2.json');
  assert.equal(protocolFilename('A.json 版本2'), 'A.json 版本2.json');
});

test('auto completion cannot turn an invalid name or a path into a valid destination', () => {
  for (const input of ['', ' ', '.JSON', '.json.json', '.', '..', 'test.', 'test..json', '../t', 'a/b.json',
    'A\\B', 'C:foo', 'NUL', 'aux.json', 'x?y', 'x\u0000', 'a'.repeat(251)]) {
    assert.equal(protocolFilename(input), '', input);
  }
  assert.equal(protocolFilename('a'.repeat(250)).length, 255);
});
