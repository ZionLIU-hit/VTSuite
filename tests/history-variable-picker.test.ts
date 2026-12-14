import assert from 'node:assert/strict';
import test from 'node:test';
import { historyVariableKey, type HistoryVariable } from '../packages/vtsuite-history/src/controller.js';
import { HISTORY_PICKER_PAGE, historyMatches, pickerPlacement } from '../packages/vtsuite-history/src/history-variable-picker.js';

const field = (telemetryId: string, packetId: string, recordingId = 'r') => ({
  telemetryId, packetId, recordingId, id:'internal/' + telemetryId, name:'母线温度',
  variableName:'temperature', group:'电源', sourceId:'A',
}) satisfies HistoryVariable;

test('history prioritizes every exact ID, preserving separate packet and recording identities', () => {
  const fields = [field('TM0010','包一'), field('tm001','包二'), field('TM001','包一'), field('TM001','包一','r2')];
  const sorted = historyMatches(fields,'  tM001 ');
  assert.deepEqual(sorted,[fields[1],fields[2],fields[3],fields[0]]);
  assert.equal(new Set(sorted.map(historyVariableKey)).size,4);
  assert.equal(historyMatches(fields,'  '),fields);
  assert.deepEqual(historyMatches(fields,'包二 Temp 电源 母线'),[fields[1]]);
  assert.deepEqual(historyMatches(fields,'包二 r2'),[]);
});

test('exact matches beyond VTM first page come first without losing any results', () => {
  assert.equal(HISTORY_PICKER_PAGE,80);
  const later = field('TM0','核心包');
  const fields = [...Array.from({length:1000}, (_,i) => field('TM0' + i,'分包')),later];
  const matches = historyMatches(fields,'tm0');
  assert.equal(matches[0],later);
  assert.equal(matches.length,fields.length);
  assert.equal(fields.at(-1),later);
});

test('popup stays attached to the history input, flips above when needed, and clamps to narrow windows', () => {
  const rect = { top:150, bottom:180, left:25, width:300 };
  assert.deepEqual(pickerPlacement(rect,1200,800,80),{left:25,top:182,width:300,maxHeight:360});
  assert.deepEqual(pickerPlacement({...rect,top:600,bottom:630},1200,680,80),{left:25,bottom:82,width:300,maxHeight:360});
  const small = pickerPlacement({...rect,left:500},255,320,1);
  assert.equal(small.left,8);
  assert.equal(small.width,239);
  assert.equal(small.top,182);
});
