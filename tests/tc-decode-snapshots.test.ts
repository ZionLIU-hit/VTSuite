import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { DecodeSnapshots } from '../packages/vtsuite-telecommand/src/decode-snapshots.js';
import { readParameterSheet } from '../packages/vtsuite-telecommand-ui/src/parameter-table-store.js';
import { compileInjection, injectionName, parameterValue } from '../packages/vtsuite-telecommand-ui/src/parameter-table.js';
import { compileReplacement, replacementName } from '../packages/vtsuite-telecommand-ui/src/telemetry-replacement.js';

const hash = 'ab'.repeat(32), modelId = 'test', signal = new AbortController().signal;
function workbook() {
  const sheet = new ExcelJS.Workbook().addWorksheet('参数');
  sheet.addRow(['参数名称', '参数编码', '参数类型', '原码长度']);
  sheet.addRow(['原码数据', '1234', '原码', 1]);
  sheet.addRow(['未选择的同码参数', '1234', 'uint8']);
  return sheet;
}
async function fixture(t: TestContext) {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-decode-'));
  t.after(() => rm(rootPath, { recursive: true, force: true }));
  const dir = path.join(rootPath, '.vtsuite');
  await mkdir(dir);
  const rows = readParameterSheet(workbook());
  const table = path.join(dir, 'parameter-table.json');
  await writeFile(table, JSON.stringify({ modelId, schemaVersion: 1, revision: 'rev1', rows, count: rows.length }));
  const items = [{ field: rows[0], value: '00' }];
  const request = { modelId, commandId: 'IN', parameters: { [injectionName]: compileInjection(items).hex },
    specialSnapshot: { items, revision: 'rev1' } };
  return { scope: { modelId, rootPath }, request, table, file: path.join(dir, 'tc-decode', hash + '.json') };
}
function decoded(sha256 = hash) {
  return { sha256, matches: [{ command_id: 'IN', specialKind: 'parameter_injection',
    parameters: { [injectionName]: '123400AA' }, reencoded_exact: true, specialPadByte: 0xaa }] };
}

test('参数总表按字节校验原码长度，未定义的宽度不自动推断', () => {
  const sheet = workbook();
  const field = readParameterSheet(sheet)[0];
  assert.equal(field.rawLength, 1);
  assert.throws(() => parameterValue(field, '1122'), /1 字节/);
  sheet.getCell('D2').value = 1.5;
  assert.throws(() => readParameterSheet(sheet), /原码长度/);
  sheet.getCell('D2').value = '/';
  assert.equal(readParameterSheet(sheet)[0].rawLength, undefined);
});

test('Host 隔离待发快照，生成后 UI 和工具从同一 SHA 恢复命中行，跨版本可重编', async t => {
  const { scope, request, table, file } = await fixture(t);
  const model = { id: modelId, rootPath: scope.rootPath };
  const library = { project: { modelForSession: async () => model },
    catalog: { load: async () => ({ models: [model], sources: [] }), registerMany: async () => [] } };
  const runtime = {
    status: () => ({ state: 'READY' }),
    policy: { load() {}, checkInferences() {}, snapshot() { return {}; } },
    async call(method: string, args: any) {
      assert.equal('specialSnapshot' in args, false);
      if (method === 'tc.command.generate') return { status: 'OK', receipt: true };
      if (method === 'tc.operation.result') return { status: 'OK', listKey: 'artifacts',
        artifacts: [{ sha256: hash.toUpperCase(), source_command_id: 'IN' }] };
      assert.ok(['tc.command.decode', 'tc.bin.decode'].includes(method));
      return { status: 'OK', decoded: decoded() };
    },
  };
  const svc = new TelecommandService(runtime as any, library as any, {} as any);
  t.mock.method(svc.communications, 'get', async () => ({}));
  const unknown = await svc.forModel('tc.bin.decode', { modelId }, signal);
  assert.equal((unknown.decoded as any).match, undefined);
  const pending = await svc.forModel('tc.command.decode', { ...request, hex: '123400AA' }, signal);
  assert.deepEqual((pending.decoded as any).match.special.items, request.specialSnapshot.items);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const saved = await svc.forModel('tc.command.generate', request, signal);
  assert.equal(saved.snapshotWarning, undefined);
  await rm(table);
  const ui = await svc.forModel('tc.bin.decode', { modelId }, signal);
  const agent = await svc.forAgent('tc.bin.decode', { modelId }, 'session', signal);
  assert.deepEqual(agent.decoded, ui.decoded);
  assert.ok(!JSON.stringify(agent).includes('未选择的同码参数'));
  const special = (agent.decoded as any).match.special;
  assert.equal(special.tableRevision, 'rev1');
  assert.equal(compileInjection(special.items).hex + 'AA', '123400AA');
  const store = new DecodeSnapshots();
  await assert.rejects(store.prepare(scope, request), /参数总表已变化/);
  const restored = await store.prepare(scope, { ...request, specialSnapshot: { ...request.specialSnapshot, restoreHash: hash } });
  assert.deepEqual(restored!.items, special.items);
  await assert.rejects(store.prepare(scope, { ...request, parameters: { [injectionName]: '123401' },
    specialSnapshot: { ...request.specialSnapshot, restoreHash: hash } }), /原码不符/);
});

test('多记录包逐包校验 SHA，快照冲突、损坏和跨型号读取禁止确认', async t => {
  const { scope, request, file } = await fixture(t);
  const store = new DecodeSnapshots(), snapshot = (await store.prepare(scope, request))!;
  assert.equal(await store.save(scope, hash, snapshot), false);
  assert.equal(await store.save(scope, hash, snapshot), false);
  const result: any = { records: [{ decoded: decoded() }, { decoded: decoded('cd'.repeat(32)) }] };
  await store.enrich(scope, result, signal);
  assert.equal(result.records[0].decoded.status, 'UNIQUE_MATCH');
  assert.equal(result.records[1].decoded.match, undefined);
  const other: any = { decoded: decoded() };
  await store.enrich({ ...scope, modelId: 'other' }, other, signal);
  assert.equal(other.decoded.match, undefined);
  assert.ok(other.snapshotWarning);
  assert.equal(await store.save(scope, hash, { ...snapshot, commandId: 'different' }), true);
  const conflict: any = { decoded: decoded() };
  await store.enrich(scope, conflict, signal);
  assert.equal(conflict.decoded.status, 'AMBIGUOUS');
  assert.equal(conflict.decoded.match, undefined);
  await writeFile(file, '{');
  const corrupt: any = { decoded: decoded() };
  await store.enrich(scope, corrupt, signal);
  assert.ok(corrupt.snapshotWarning);
  assert.equal(corrupt.decoded.match, undefined);
});

test('遥测替换生成快照保留自动偏移标记，工具输入原码也能构建可验证规则', async t => {
  const { scope } = await fixture(t);
  const rows = [{ address: '01', length: '2', offset: '-1' }, { address: '03', length: '4', offset: '' }];
  const parameters = { [replacementName]: compileReplacement(rows).hex };
  const store = new DecodeSnapshots();
  const args = { commandId: 'TM', parameters };
  const snapshot = (await store.prepare(scope, { ...args, specialSnapshot: { rows } }))!;
  assert.equal((await store.prepare(scope, args))!.rows![1].offset, '1');
  await store.save(scope, hash, snapshot);
  const result: any = { decoded: { sha256: hash, matches: [
    { command_id: 'TM', parameters, reencoded_exact: true, specialKind: 'telemetry_replacement' },
  ] } };
  await store.enrich(scope, result, signal);
  assert.deepEqual(result.decoded.match.special.rows, rows);
  assert.equal(compileReplacement(result.decoded.match.special.rows).hex, parameters[replacementName]);
});
