import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
const [reference, candidate, protocol] = process.argv.slice(2);
if (!reference || !candidate || !protocol) throw new Error('Usage: node scripts/compare-vtc-core.mjs <reference-exe> <candidate-exe> <protocol-xml-or-json>');
const temporary = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-core-compare-'));
try {
  const input = path.join(temporary, 'input.json');
  await writeFile(input, JSON.stringify({ path: path.resolve(protocol) }));
  const run = executable => {
    const result = spawnSync(path.resolve(executable), [input], { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr.toString() || result.stdout.toString());
    return JSON.parse(result.stdout.toString());
  };
  const original = run(reference), migrated = run(candidate);
  assert.deepEqual(migrated, original);
  console.log(JSON.stringify({ status: 'PASS', definitionsCompared: migrated.commands.length,
    successfulPreviewsCompared: migrated.commands.filter(row => row.preview.ok).length,
    rejectedPreviewsCompared: migrated.commands.filter(row => !row.preview.ok).length,
    warningsCompared: migrated.warnings.length,
    comparison: 'full command definitions, exact preview bytes/HEX/checksums/field ranges and decoder objects' }, null, 2));
} finally { await rm(temporary, { recursive: true, force: true }); }
