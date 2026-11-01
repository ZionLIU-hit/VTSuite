import test from 'node:test';
import assert from 'node:assert/strict';
import { DecodeView } from '../packages/vtsuite-telecommand-ui/src/decode-view.js';

function nodes(node: any): any[] {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  return typeof node === 'object' ? [node, ...nodes(node.props?.children)] : [String(node)];
}
const match = { command_name: '新指令', command_id: 'TC_001', clipboardText: '原生解析文本', businessRows: [{ name: '参数1', value: '3', remark: '说明' }] };
test('BIN decode presents the compact business result without technical status/JSON or duplicate copy controls', () => {
  let copied = '';
  const tree = nodes(DecodeView({ value: { status: 'OK', decoded: { status: 'UNIQUE_MATCH', protocolName: 'TCtest.json', size: 10, hex: '01 02', sha256: 'private-fingerprint', matches: [match], diagnostics: [{ code: 'INTERNAL', message: 'diagnostic-only' }] } }, onCopy: value => { copied = value; } }));
  const text = tree.filter(node => typeof node === 'string').join(' ');
  for (const value of ['匹配结果', '遥控协议：', 'TCtest.json', '新指令', 'TC_001', '参数1', '3']) assert.ok(text.includes(value));
  for (const value of ['唯一匹配', 'UNIQUE_MATCH', '技术诊断', 'private-fingerprint', 'diagnostic-only']) assert.ok(!text.includes(value));
  const buttons = tree.filter(node => node.type === 'button' && node.props.children === '复制解析结果');
  assert.equal(buttons.length, 1); buttons[0].props.onClick(); assert.equal(copied, '原生解析文本');
});
test('ambiguous and invalid decoded data cannot be copied as one confirmed result', () => {
  for (const decoded of [{ status: 'MULTIPLE_MATCHES', matches: [match, match] }, { status: 'CHECKSUM_FAILED', matches: [match], error_message: '校验失败，请检查报文。' }]) {
    const tree = nodes(DecodeView({ value: { status: 'OK', decoded } }));
    assert.equal(tree.filter(node => node.type === 'button' && node.props.children === '复制解析结果').length, 0);
  }
});
