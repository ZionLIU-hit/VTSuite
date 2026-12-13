import test from 'node:test';
import assert from 'node:assert/strict';
import { initialSaveLocation, destinationDirectory, saveLocationGroup } from '../packages/vtsuite-telemetry-ui/src/save-locations.js';
const sources=[{id:'tc',type:'directory',category:'协议与配置',resourceKind:'tc_protocol'},{id:'tm',type:'directory',category:'协议与配置',resourceKind:'tm_protocol'},{id:'data',type:'directory',category:'试验数据',displayName:'数据'},{id:'external-file',type:'file',resourceKind:'tm_protocol'}];
test('first-use protocol and recording/raw destinations select their model resource directory',()=>{
  assert.equal(initialSaveLocation(sources,{},'new','telemetry.json').sourceId,'tm');
  assert.equal(initialSaveLocation(sources,{},'saveAs','protocol.json').sourceId,'tm');
  assert.equal(initialSaveLocation(sources,{},'record','recording.sqlite').sourceId,'data');
  assert.equal(initialSaveLocation(sources,{},'raw','protocol-frame.bin').sourceId,'data');
});
test('remembered directory is reused with a new protocol-derived filename, independently by operation',()=>{
  const saved={export:{sourceId:'data',relativeDirectory:'exports/上次目录'},record:{sourceId:'data',relativeDirectory:'run1'}};
  assert.deepEqual(initialSaveLocation(sources,saved,'export','new-protocol.xml'),{sourceId:'data',relativeDirectory:'exports/上次目录',relativePath:'exports/上次目录/new-protocol.xml'});
  assert.equal(initialSaveLocation(sources,saved,'new','new.json').sourceId,'tm');
  assert.equal(initialSaveLocation(sources,saved,'record','recording.sqlite').relativeDirectory,'run1');
});
test('removed or file-only remembered sources fall back normally and do not retain a stale directory',()=>{
  assert.deepEqual(initialSaveLocation(sources,{export:{sourceId:'deleted',relativeDirectory:'old/subdir'}},'export','current.json'),{sourceId:'tm',relativeDirectory:'',relativePath:'current.json'});
  assert.equal(initialSaveLocation(sources,{record:{sourceId:'external-file',relativeDirectory:'old'}},'record','recording.sqlite').sourceId,'data');
  assert.equal(destinationDirectory('runs\\one\\frame.bin'),'runs/one');assert.equal(destinationDirectory('protocol.json'),'');
  assert.equal(saveLocationGroup('source-export'),'export');assert.equal(saveLocationGroup('save-as'),'saveAs');
});

test('manual and automatic recording dialogs share the managed database and retain explicit destinations', () => {
  const folders = [
    { id: 'specs', type: 'directory', category: '试验数据', displayName: '测试细则', absolutePath: 'D:/Model/测试细则' },
    { id: 'data', type: 'directory', category: '试验数据', displayName: '试验资料', absolutePath: 'D:/Model/数据' },
  ];
  for (const kind of ['record', 'record-location']) {
    const group = saveLocationGroup(kind)!;
    const initial = (sourceId: string, relativeDirectory: string) => initialSaveLocation(folders, {
      record: { sourceId, relativeDirectory },
    }, group, 'recording.sqlite', 'd:\\model');
    assert.equal(initial('missing', 'stale').sourceId, 'data');
    assert.equal(initial('data', '').relativePath, 'database/recording.sqlite');
    assert.equal(initial('data', '.').relativePath, 'database/recording.sqlite');
    assert.equal(initial('data', 'run\\one').relativePath, 'run/one/recording.sqlite');
    assert.equal(initial('specs', '').relativePath, 'recording.sqlite');
  }
  assert.equal(initialSaveLocation(folders, {}, 'raw', 'capture.bin', 'd:\\model').relativePath, 'capture.bin');
});
