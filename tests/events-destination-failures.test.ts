import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { tcFixture } from './tc-fixtures.js';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { LibraryScopeResolver } from '../packages/vtsuite-runtime-host/src/access.js';

async function fixtureModel(name: string) {
  const runtime = await tcFixture(), signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(runtime.root, `${name}-catalog.json`) });
  const model = await library.catalog.create({ name }, signal), dataDirectory = path.join(runtime.root, `${name}-data`);
  await mkdir(dataDirectory, { recursive: true });
  const dataSource = await library.catalog.register({ modelId: model.id, path: dataDirectory, category: '试验数据', displayName: '数据', tags: [] }, signal);
  const protocolSource = await library.catalog.register({ modelId: model.id, path: runtime.protocolPath, resourceKind: 'tc_protocol', category: '协议与配置', displayName: '协议' }, signal);
  const resolver = new LibraryScopeResolver(library), events = new EventsService(runtime.manager, library);
  return { ...runtime, library, model, dataDirectory, dataSource, protocolSource, resolver, events, signal };
}
const norm = (value: string) => value.replaceAll('\\', '/').toLowerCase();
const pathExists = async (value: string) => stat(value).then(() => true, () => false);
function assertWithin(root: string, target: string) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  assert.ok(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), `Expected ${target} to stay under isolated fixture ${root}`);
}
function readDirectorySddl(directory: string) {
  const script = `$p=$env:VTSUITE_EVENT_TEST_DIRECTORY; $acl=[System.IO.Directory]::GetAccessControl($p); $parts=[System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access; [Console]::Out.Write($acl.GetSecurityDescriptorSddlForm($parts))`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', env: { ...process.env, VTSUITE_EVENT_TEST_DIRECTORY: directory } }).trim();
}
function readDirectoryAccess(directory: string) {
  const script = `$p=$env:VTSUITE_EVENT_TEST_DIRECTORY; $acl=[System.IO.Directory]::GetAccessControl($p); $rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { '{0}|{1}|{2}|{3}|{4}|{5}' -f $_.IdentityReference.Value,[int]$_.FileSystemRights,$_.AccessControlType.ToString(),[int]$_.InheritanceFlags,[int]$_.PropagationFlags,$_.IsInherited } | Sort-Object); $state=@('protected='+$acl.AreAccessRulesProtected,'canonical='+$acl.AreAccessRulesCanonical)+$rules; [Console]::Out.Write((ConvertTo-Json -InputObject $state -Compress))`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', env: { ...process.env, VTSUITE_EVENT_TEST_DIRECTORY: directory } }).trim();
}
function setAccessDenied(directory: string, sddl: string) {
  assertWithin(path.dirname(directory), directory);
  const script = `$p=$env:VTSUITE_EVENT_TEST_DIRECTORY; $acl=[System.IO.Directory]::GetAccessControl($p); $parts=[System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access; if($acl.GetSecurityDescriptorSddlForm($parts) -ne $env:VTSUITE_EVENT_TEST_SDDL){throw 'Fixture ACL changed before the temporary denial.'}; $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; $rights=[System.Security.AccessControl.FileSystemRights]::CreateFiles -bor [System.Security.AccessControl.FileSystemRights]::CreateDirectories -bor [System.Security.AccessControl.FileSystemRights]::WriteData -bor [System.Security.AccessControl.FileSystemRights]::AppendData; $inherit=[System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit; $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($sid,$rights,$inherit,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Deny); $null=$acl.AddAccessRule($rule); [System.IO.Directory]::SetAccessControl($p,$acl)`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', env: { ...process.env, VTSUITE_EVENT_TEST_DIRECTORY: directory, VTSUITE_EVENT_TEST_SDDL: sddl } });
}
function restoreAccess(directory: string, sddl: string) {
  const script = `$p=$env:VTSUITE_EVENT_TEST_DIRECTORY; $parts=[System.Security.AccessControl.AccessControlSections]::Access; $acl=[System.IO.Directory]::GetAccessControl($p); $acl.SetSecurityDescriptorSddlForm($env:VTSUITE_EVENT_TEST_SDDL,$parts); [System.IO.Directory]::SetAccessControl($p,$acl)`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', env: { ...process.env, VTSUITE_EVENT_TEST_DIRECTORY: directory, VTSUITE_EVENT_TEST_SDDL: sddl } });
}

test('two models export into their own registered data folders and do not mix events', async () => {
  const f = await tcFixture(), signal = new AbortController().signal;
  try {
    const library = createServices({ catalogPath: path.join(f.root, 'models-catalog.json') });
    const a = await library.catalog.create({ name: '型号甲', code: 'MODEL_A' }, signal), b = await library.catalog.create({ name: '型号乙', code: 'MODEL_B' }, signal);
    const dataA = path.join(f.root, 'model-a-data'), dataB = path.join(f.root, 'model-b-data'); await mkdir(dataA); await mkdir(dataB);
    const sourceA = await library.catalog.register({ modelId: a.id, path: dataA, category: '试验数据' }, signal), sourceB = await library.catalog.register({ modelId: b.id, path: dataB, category: '试验数据' }, signal);
    const protocolA = await library.catalog.register({ modelId: a.id, path: f.protocolPath, resourceKind: 'tc_protocol', category: '协议与配置' }, signal), protocolB = await library.catalog.register({ modelId: b.id, path: f.protocolPath, resourceKind: 'tc_protocol', category: '协议与配置' }, signal);
    const scopeResolver = new LibraryScopeResolver(library), events = new EventsService(f.manager, library), scopeA = await scopeResolver.forModel(a.id, signal), scopeB = await scopeResolver.forModel(b.id, signal);
    for (const scope of [scopeA, scopeB]) {
      const changed = await f.manager.call('tc.interface.update', scopeResolver.nativeArguments(scope, { targetType: 'standard', configuration: { host: '127.0.0.1', port: 0xC000, mode: 'simulation', enabled: true, wrapStandard: false } }));
      assert.equal(changed.status, 'OK');
    }
    await f.manager.call('tc.protocol.open', scopeResolver.nativeArguments(scopeB, { protocolResourceId: resourceId(protocolB.id, '') }));
    const prepared = await f.manager.call('tc.send.prepare', scopeResolver.nativeArguments(scopeB, { protocolResourceId: resourceId(protocolB.id, ''), commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 2 }, requestId: 'model-b-prepare-only' }));
    assert.equal(prepared.status, 'PENDING_AUTH'); // Prepared for approval; no UDP write is performed.
    assert.deepEqual((await f.manager.call('event.query', scopeResolver.nativeArguments(scopeB, { category: 'send' }))).events, []);
    // Only externally submitted requests need an inbox entry for manual review.
    const external = { ...scopeB, actor: { kind: 'agent' as const } };
    await f.manager.call('tc.send.prepare', scopeResolver.nativeArguments(external, { protocolResourceId: resourceId(protocolB.id, ''), commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 2 }, requestId: 'model-b-external' }));
    const defaultA = await events.forModel('export.options', { modelId: a.id }, signal) as unknown as Record<string, any>;
    const defaultB = await events.forModel('export.options', { modelId: b.id }, signal) as unknown as Record<string, any>;
    assert.equal((defaultA.default as any).sourceId, sourceA.id); assert.equal((defaultB.default as any).sourceId, sourceB.id);
    const exportedA = await events.forModel('export', { modelId: a.id, destination: { sourceId: sourceA.id, relativePath: '事件记录' }, fileName: 'model-a.jsonl', category: 'diagnostic' }, signal) as unknown as Record<string, any>;
    const exportedB = await events.forModel('export', { modelId: b.id, destination: { sourceId: sourceB.id, relativePath: '事件记录' }, fileName: 'model-b.jsonl', category: 'all' }, signal) as unknown as Record<string, any>;
    assert.ok(norm(String(exportedA.path)).startsWith(norm(dataA) + '/')); assert.ok(norm(String(exportedB.path)).startsWith(norm(dataB) + '/'));
    const rowsA = (await readFile(String(exportedA.path), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const rowsB = (await readFile(String(exportedB.path), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.ok(rowsA.length > 0 && rowsA.every(row => row.modelId === a.id)); assert.ok(rowsB.length > 0 && rowsB.every(row => row.modelId === b.id));
    assert.ok(!rowsA.some(row => row.type === 'tc.send.requested')); assert.deepEqual(rowsB.filter(row => row.type === 'tc.send.requested').map(row => row.requestId), ['model-b-external']);
  } finally { await f.dispose(); }
});

test('temporarily unavailable registered data directory fails explicitly and never falls back', async () => {
  const f = await fixtureModel('offline-directory'); const offlinePath = `${f.dataDirectory}.temporarily-offline`;
  try {
    const scope = await f.resolver.forModel(f.model.id, f.signal);
    await f.manager.call('tc.interface.update', f.resolver.nativeArguments(scope, { targetType: 'standard', configuration: { host: '127.0.0.1', port: 0xC001, mode: 'simulation', enabled: true, wrapStandard: false } }));
    await rename(f.dataDirectory, offlinePath);
    const options = await f.events.forModel('export.options', { modelId: f.model.id }, f.signal) as unknown as Record<string, any>;
    assert.equal((options.destinations as any[]).length, 0);
    await assert.rejects(f.events.forModel('export', { modelId: f.model.id, destination: { sourceId: f.dataSource.id, relativePath: '' }, fileName: 'must-not-fallback.jsonl' }, f.signal), (error: any) => error.code === 'EXPORT_SOURCE_UNAVAILABLE');
    await assert.rejects(readFile(path.join(f.dataDirectory, 'must-not-fallback.jsonl')));
    await assert.rejects(readdir(path.join(f.root, 'runtime', 'exports')));
  } finally { if (!(await pathExists(f.dataDirectory)) && await pathExists(offlinePath)) await rename(offlinePath, f.dataDirectory); await f.dispose(); }
});

test('an ACL-denied registered data folder reports a write failure without any fallback directory', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixtureModel('unwritable-directory'); let originalSddl = '', originalAccess = '', denied = false;
  try {
    assertWithin(f.root, f.dataDirectory);
    originalSddl = readDirectorySddl(f.dataDirectory);
    originalAccess = readDirectoryAccess(f.dataDirectory);
    assert.ok(originalSddl.length > 0);
    assert.ok(originalAccess.length > 0);
    const scope = await f.resolver.forModel(f.model.id, f.signal);
    await f.manager.call('tc.interface.update', f.resolver.nativeArguments(scope, { targetType: 'standard', configuration: { host: '127.0.0.1', port: 0xC002, mode: 'simulation', enabled: true, wrapStandard: false } }));
    denied = true; setAccessDenied(f.dataDirectory, originalSddl);
    await assert.rejects(f.events.forModel('export', { modelId: f.model.id, destination: { sourceId: f.dataSource.id, relativePath: 'acl-blocked' }, fileName: 'denied.jsonl' }, f.signal), (error: any) => error.code === 'EXPORT_FAILED');
    await assert.rejects(readFile(path.join(f.dataDirectory, 'acl-blocked', 'denied.jsonl')));
    await assert.rejects(readdir(path.join(f.root, 'runtime', 'exports')));
  } finally {
    try {
      if (denied && originalSddl) { restoreAccess(f.dataDirectory, originalSddl); assert.equal(readDirectoryAccess(f.dataDirectory), originalAccess, 'the fixture directory access rules and inheritance behavior must be restored'); }
    } finally { await f.dispose(); }
  }
});
