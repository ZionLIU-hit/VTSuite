import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const worktree = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultBuild = resolve(worktree, '.local/reference/build-oracle');
const referenceOracle = process.env.VTSUITE_TM_VTM_ORACLE
  ?? resolve(defaultBuild, 'vtm_pinned_decoder_oracle.exe');
const candidateOracle = process.env.VTSUITE_TM_CANDIDATE_ORACLE
  ?? resolve(defaultBuild, 'vtsuite_tm_decoder_under_test.exe');
const available = existsSync(referenceOracle) && existsSync(candidateOracle);

function decodeWith(executable: string): unknown[] {
  const result = spawnSync(executable, [], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

test('TM decoder matches pinned VTM values field by field', {
  skip: available ? false : 'Build the pinned oracle and set the two oracle executable paths.',
}, () => {
  const expected = decodeWith(referenceOracle);
  const actual = decodeWith(candidateOracle);

  assert.deepEqual(expected, [
    {
      id: 'UInt64',
      rawInteger: '18446744073709551614',
      logicalRawHex: 'FFFFFFFFFFFFFFFE',
      rawIntegerArray: [],
      engineeringValue: '1.8446744073709552e+19',
      engineeringArray: [],
      quality: 1,
    },
    {
      id: 'Signed12',
      rawInteger: '2047',
      logicalRawHex: '7FF',
      rawIntegerArray: [],
      engineeringValue: '2047',
      engineeringArray: [],
      quality: 1,
    },
    {
      id: 'Array16x2',
      rawInteger: '',
      logicalRawHex: '',
      rawIntegerArray: ['4660', '255'],
      engineeringValue: '4660',
      engineeringArray: ['4660', '255'],
      quality: 1,
    },
    {
      id: 'Formula',
      rawInteger: '6',
      logicalRawHex: '6',
      rawIntegerArray: [],
      engineeringValue: '4',
      engineeringArray: [],
      quality: 1,
    },
  ]);
  assert.deepEqual(actual, expected);
});
