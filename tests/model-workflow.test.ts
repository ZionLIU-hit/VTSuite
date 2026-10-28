import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServices } from '../packages/vtsuite-library/src/index.js';
import { LibraryScopeResolver } from '../packages/vtsuite-runtime-host/src/access.js';

const run = promisify(execFile);
const signal = () => new AbortController().signal;

test('removing a model revokes model access for its catalog and workspace sessions until explicit rebind', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'vtsuite-session-revocation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const services = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const first = await services.catalog.create({ name: '已删除型号' }, signal());
  const next = await services.catalog.create({ name: '明确重绑目标' }, signal());
  const oldWorkspace = 'removed-model-workspace';
  await services.catalog.change(signal(), data => { data.models.find(row => row.id === first.id)!.workspaceId = oldWorkspace; });
  services.project.runtime = { createWorkspace: async () => assert.fail('diagnostics must not create a workspace'), sessionWorkspace: async id => id === 'workspace-only-session' ? oldWorkspace : undefined };
  await services.catalog.bindSession(first.id, 'catalog-session', signal());
  await services.catalog.removeModel(first.id, signal(), ['workspace-session']);
  for (const sessionId of ['catalog-session', 'workspace-session']) {
    await assert.rejects(services.project.modelForSession(sessionId, signal()), { status: 'SESSION_MODEL_REBIND_REQUIRED' });
  }
  await assert.rejects(services.project.modelForSession('workspace-only-session', signal()), { status: 'SESSION_MODEL_REBIND_REQUIRED' });
  await assert.rejects(new LibraryScopeResolver(services).forAgent('workspace-session', undefined, signal()), { code: 'SESSION_MODEL_REBIND_REQUIRED' });
  await assert.rejects(new LibraryScopeResolver(services).forAgent('workspace-only-session', undefined, signal()), { code: 'SESSION_MODEL_REBIND_REQUIRED' });
  assert.equal(await services.project.modelForSession('never-associated-global-session', signal()), undefined);
  const catalog = await services.catalog.load(signal());
  assert.equal(catalog.schemaVersion, 1);
  assert.deepEqual(new Set(catalog.revokedSessionIds), new Set(['catalog-session', 'workspace-session']));
  assert.deepEqual(catalog.revokedWorkspaceIds, [oldWorkspace]);
  await services.catalog.bindSession(next.id, 'catalog-session', signal());
  assert.equal((await services.project.modelForSession('catalog-session', signal()))?.id, next.id);
  await services.catalog.bindSession(next.id, 'workspace-only-session', signal());
  assert.equal((await services.project.modelForSession('workspace-only-session', signal()))?.id, next.id);
  await assert.rejects(services.project.modelForSession('workspace-session', signal()), { status: 'SESSION_MODEL_REBIND_REQUIRED' });
  const other = await services.catalog.create({ name: '冲突的另一个型号' }, signal());
  await services.catalog.change(signal(), data => { data.models.find(row => row.id === next.id)!.agentSessionIds = ['multi-model-session']; data.models.find(row => row.id === other.id)!.agentSessionIds = ['multi-model-session']; });
  await assert.rejects(services.project.modelForSession('multi-model-session', signal()), { status: 'SESSION_SCOPE_CONFLICT' });
  await services.catalog.bindSession(other.id, 'multi-model-session', signal());
  assert.equal((await services.project.modelForSession('multi-model-session', signal()))?.id, other.id);
});

test('Git diagnosis distinguishes non-repository, unborn branch, dirty branch, detached HEAD and unreadable state', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'vtsuite-git-diagnosis-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const services = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const rootPath = path.join(root, 'project'); await mkdir(rootPath);
  const model = await services.catalog.create({ name: 'Git 诊断' }, signal());
  await services.catalog.change(signal(), data => { data.models.find(row => row.id === model.id)!.rootPath = rootPath; });
  assert.equal((await services.project.diagnoseGit(model.id, signal())).gitState, 'NOT_A_REPOSITORY');

  await run('git', ['init', '-b', 'main', rootPath], { windowsHide: true });
  let result = await services.project.diagnoseGit(model.id, signal());
  assert.equal(result.gitState, 'NO_INITIAL_COMMIT');
  assert.equal(result.branch, 'main');
  assert.equal((await services.project.diagnoseGit(model.id, signal())).gitState, 'NO_INITIAL_COMMIT');
  await run('git', ['-C', rootPath, 'config', 'user.name', 'VTSuite Test'], { windowsHide: true });
  await run('git', ['-C', rootPath, 'config', 'user.email', 'vtsuite-test@example.invalid'], { windowsHide: true });
  const file = path.join(rootPath, 'source.txt'); await writeFile(file, 'first');
  await run('git', ['-C', rootPath, 'add', 'source.txt'], { windowsHide: true });
  await run('git', ['-C', rootPath, 'commit', '-m', 'test baseline'], { windowsHide: true });
  result = await services.project.diagnoseGit(model.id, signal());
  assert.equal(result.gitState, 'BRANCH'); assert.equal(result.branch, 'main'); assert.equal(result.hasUncommittedChanges, false);
  await writeFile(file, 'dirty');
  result = await services.project.diagnoseGit(model.id, signal());
  assert.equal(result.gitState, 'BRANCH'); assert.equal(result.hasUncommittedChanges, true); assert.equal(result.changedCount, 1);
  await run('git', ['-C', rootPath, 'checkout', '--detach', 'HEAD'], { windowsHide: true });
  result = await services.project.diagnoseGit(model.id, signal());
  assert.equal(result.gitState, 'DETACHED_HEAD'); assert.equal(result.hasCommit, true);
  assert.equal((await run('git', ['-C', rootPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { windowsHide: true }).catch(() => ({ stdout: '' }))).stdout, '');
  await writeFile(path.join(rootPath, '.git', 'HEAD'), 'not a valid ref\n');
  result = await services.project.diagnoseGit(model.id, signal());
  assert.equal(result.gitState, 'STATUS_READ_FAILED');
});
