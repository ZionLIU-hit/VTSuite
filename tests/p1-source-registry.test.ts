import test from 'node:test';
import assert from 'node:assert/strict';
import { businessPayloadBytes } from '../packages/vtsuite-runtime-host/src/access.js';
import { SourceRegistry } from '../packages/vtsuite-runtime-host/src/source-registry.js';

const file = (id: number) => ({ modelId: 'm', id: String(id), absolutePath: '/tmp/' + '合成'.repeat(50) + '/' + id, type: 'file' });
const request = (sources: object[], accessSerial = 1, actor = { kind: 'ui' }) =>
  ({ modelId: 'm', scope: { modelId: 'm', actor, sources, accessSerial } });

test('large file registries are chunked once and business frames carry only an actor-bound reference', async () => {
  const registry = new SourceRegistry();
  const rows = Array.from({ length: 5000 }, (_, i) => file(i));
  const payload = request(rows);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) > 1024 * 1024);
  assert.ok(businessPayloadBytes(payload) < 1024);
  assert.ok(businessPayloadBytes({ ...payload, specification: 'x'.repeat(700001) }) > 700000);
  let count = 0, chunks = 0, binds = 0;
  const write = async (args: Record<string, unknown>) => {
    assert.ok(Buffer.byteLength(JSON.stringify(args)) <= 400 * 1024);
    if (args.bind) { binds++; return { count, sourceRef: 'agent-ref' }; }
    assert.equal(args.offset, count);
    chunks++;
    count += (args.rows as object[]).length;
    return { count, sourceRef: args.last ? 'ui-ref' : '' };
  };
  const [ui, agent] = await Promise.all([registry.compact(payload, write),
    registry.compact(request(rows, 2, { kind: 'agent' }), write)]);
  assert.ok(chunks > 1);
  assert.equal(binds, 1);
  assert.equal(count, 5000);
  assert.equal((agent.scope as any).sourceRef, 'agent-ref');
  assert.equal((ui.scope as any).sourceRef, 'ui-ref');
  assert.equal((ui.scope as any).sources, undefined);
  for (const method of ['event.query', 'tc.protocol.read', 'test.spec.preflight']) {
    const params = await registry.compact(payload, write);
    assert.ok(Buffer.byteLength(JSON.stringify({ method, params })) < 1024);
  }
  assert.equal(count, 5000);
  const removed = await registry.compact(request([], 3), async () => ({ count: 0, sourceRef: 'revoked' }));
  assert.notEqual((ui.scope as any).sourceRevision, (removed.scope as any).sourceRevision);
  await assert.rejects(registry.compact(payload, write), { code: 'SCOPE_EXPIRED' });
});

test('directory entries do not enumerate children, incomplete uploads and reconnects never reuse handles', async () => {
  const req = request([{ ...file(1), type: 'directory' }]);
  const registry = new SourceRegistry();
  await assert.rejects(registry.compact(req, async () => ({ count: 0, sourceRef: 'invalid' })), { code: 'SCOPE_INVALID' });
  let n = 0;
  for (const r of [registry, new SourceRegistry()]) {
    await r.compact(req, async chunk => {
      assert.equal(chunk.offset, 0);
      assert.equal((chunk.rows as object[]).length, 1);
      return { count: 1, sourceRef: String(++n) };
    });
  }
  assert.equal(n, 2);
  await assert.rejects(registry.compact({ ...req, modelId: 'other' }, async () => ({})), { code: 'MODEL_SCOPE_DENIED' });
});
