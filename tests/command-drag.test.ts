import test from 'node:test';
import assert from 'node:assert/strict';
import { commandDragProps, hasCommandDrag, libraryCommandDrag, readCommandDrag, type CommandDrag } from '../packages/vtsuite-library-ui/src/command-drag.js';
import { uiResourceId, type UiSource } from '../packages/vtsuite-library-ui/src/remote.js';

function simulateDrag(value: CommandDrag) {
  const contents = new Map<string, string>();
  const transfer: Pick<DataTransfer, 'effectAllowed' | 'types' | 'setData' | 'getData'> = {
    effectAllowed: 'none',
    get types() { return [...contents.keys()]; },
    setData(type: string, data: string) { contents.set(type, data); },
    getData(type: string) { return contents.get(type) ?? ''; },
  };
  const props = commandDragProps(value);
  assert.equal(props.draggable, true);
  props.onDragStart!({ dataTransfer: transfer });
  return transfer;
}

const modelId = 'model-a';
const resourceId = uiResourceId('tc', '子目录/协议.json');
const command: CommandDrag = { kind: 'command', modelId, resourceId, name: '指令 A', commandId: 'TC_001' };

test('drag payloads preserve resource identities and copy only model-scoped references', () => {
  const items: CommandDrag[] = [
    command, { kind: 'protocol', modelId, resourceId, name: '协议.json' },
    { kind: 'bin', modelId, resourceId: uiResourceId('bin'), name: '指令.bin' },
  ];
  for (const item of items) {
    const transfer = simulateDrag(Object.assign({}, item, { parameters: { demo: 'omitted' }, bytes: 'omitted' }));
    assert.equal(transfer.effectAllowed, 'copy');
    assert.equal(transfer.types.length, 1);
    assert.equal(transfer.getData('text/plain'), '');
    assert.ok(!transfer.getData(transfer.types[0]).includes('omitted'));
    assert.equal(hasCommandDrag({ types: transfer.types }), true);
    assert.deepEqual(readCommandDrag(transfer, modelId), item);
    assert.equal(readCommandDrag(transfer, 'model-b'), undefined);
  }
  const file = simulateDrag({ kind: 'protocol', modelId, resourceId, name: 'D:\\folder\\协议.json' });
  assert.equal(readCommandDrag(file, modelId)?.name, '协议.json');
  assert.ok(!file.getData(file.types[0]).includes('folder'));
});

test('plain-text step reordering is unaffected and malformed drops are rejected', () => {
  assert.equal(hasCommandDrag({ types: ['text/plain'] }), false);
  const data = simulateDrag(command);
  const type = data.types[0];
  for (const malformed of [
    'step-abc', '', '{}', 'null', 'x'.repeat(65537),
    ...[{ kind: 'file' }, { kind: 'protocol' }, { commandId: '' }, { name: 1 }, { resourceId: 'C:/unregistered' },
      { resourceId: 'vts1.invalid' }, { resourceId: uiResourceId('', 'file.json') },
      { resourceId: uiResourceId('registered', '../test.json') },
      { resourceId: uiResourceId('registered', 'C:/other/test.json') }].map(props => JSON.stringify({ ...command, ...props })),
  ]) {
    data.setData(type, malformed);
    assert.equal(readCommandDrag(data, modelId), undefined);
  }
});

test('only accessible, typed protocol and BIN files are draggable, including nested children', () => {
  const source: UiSource = {
    id: 'tc', sourceId: 'tc', modelId, exists: true, type: 'directory', resourceKind: 'tc_protocol',
    displayName: '协议', category: '协议与配置', absolutePath: 'D:/项目/协议', tags: [], status: 'OK',
  };
  assert.equal(libraryCommandDrag(source, uiResourceId('tc')), undefined);
  assert.equal(libraryCommandDrag(source, resourceId, 'notes.md'), undefined);
  assert.equal(libraryCommandDrag({ ...source, resourceKind: 'tm_protocol' }, resourceId, '协议.json'), undefined);
  assert.equal(libraryCommandDrag({ ...source, resourceKind: undefined }, resourceId, '协议.json'), undefined);
  assert.deepEqual(libraryCommandDrag(source, resourceId, '协议.json'), { kind: 'protocol', modelId, resourceId, name: '协议.json' });
  const bin: UiSource = { ...source, type: 'file', resourceKind: 'command_library', absolutePath: 'D:/项目/指令/测试.BIN', displayName: '测试' };
  assert.equal(libraryCommandDrag({ ...bin, exists: false }, resourceId), undefined);
  assert.equal(libraryCommandDrag({ ...bin, documentValid: false }, resourceId), undefined);
  assert.deepEqual(libraryCommandDrag(bin, uiResourceId('bin')), { kind: 'bin', modelId, resourceId: uiResourceId('bin'), name: '测试' });
  assert.deepEqual(commandDragProps(undefined), {});
});
