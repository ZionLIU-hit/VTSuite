import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tcFixture } from './tc-fixtures.js';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { LibraryScopeResolver } from '../packages/vtsuite-runtime-host/src/access.js';

test('public Host event API uses existing Catalog/Session bindings and the real shared native Event Store', async () => {
  const f = await tcFixture(), signal = new AbortController().signal;
  try {
    const library = createServices({ catalogPath: path.join(f.root, 'library/catalog.json') });
    const a = await library.catalog.create({ name: '型号甲' }, signal), b = await library.catalog.create({ name: '型号乙' }, signal);
    await library.catalog.bindSession(a.id, 'session-a', signal); await library.catalog.bindSession(b.id, 'session-b', signal);
    const sa = await library.catalog.register({ modelId: a.id, path: f.protocolPath }, signal), sb = await library.catalog.register({ modelId: b.id, path: f.protocolPath }, signal);
    const access = new LibraryScopeResolver(library), events = new EventsService(f.manager, library);
    const scope = await access.forAgent('session-a', undefined, signal);
    assert.equal(scope.modelId, a.id); assert.equal(scope.sources.length, 1);
    const sanitized = access.nativeArguments(scope, { modelId: b.id, scope: { modelId: b.id }, actor: { kind: 'ui' }, operatorProof: 'forged', resourceId: resourceId(sa.id, '') });
    assert.equal(sanitized.modelId, a.id); assert.equal((sanitized.scope as any).actor.kind, 'agent'); assert.equal(sanitized.operatorProof, undefined);
    assert.throws(() => access.nativeArguments(scope, { protocolResourceId: resourceId(sb.id, '') }), (e: any) => e.code === 'MODEL_SCOPE_DENIED');
    await f.manager.call('tc.interface.update', access.nativeArguments(scope, { configuration: { port: 54321, mode: 'simulation', host: '127.0.0.1' } }));
    const result = await events.forAgent('query', {}, 'session-a', signal); assert.ok((result.events as any[]).length); assert.ok((result.events as any[]).every(e => e.modelId === a.id)); assert.equal((result.events as any[])[0].source, 'agent');
    const other = await events.forAgent('query', {}, 'session-b', signal); assert.deepEqual(other.events, []);
    await assert.rejects(events.forAgent('query', { modelId: b.id }, 'session-a', signal), (e: any) => e.code === 'MODEL_SCOPE_DENIED');
    await assert.rejects(events.forAgent('query', {}, 'unbound-session', signal), (e: any) => e.code === 'MODEL_CONTEXT_REQUIRED');
    assert.equal(f.manager.status().state, 'READY');
  } finally { await f.dispose(); }
});
