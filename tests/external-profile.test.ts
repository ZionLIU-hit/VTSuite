import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('PowerShell profile switch preserves unrelated data and refuses ambiguous runtime configuration',
  { skip: process.platform !== 'win32' }, t => {
    const root = mkdtempSync(join(tmpdir(), 'vt-profile-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    function fixture(profile: string) {
      const folder = join(root, 'profiles', profile);
      const plugin = join(folder, 'node_modules', '@vtsuite', 'all');
      mkdirSync(plugin, { recursive: true });
      copyFileSync('packages/vtsuite-all/cordis.patch.yml', join(plugin, 'cordis.patch.yml'));
      return join(folder, 'cordis.patch.yml');
    }
    const desktop = fixture('desktop');
    const dedicated = 'vtsuite-runtime-telecommand-dev';
    const standalone = fixture(dedicated);
    function run(mode: 'Enable' | 'Disable', profile = 'desktop', success = true) {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', resolve('scripts/Set-VTSuiteExternal.ps1'), '-Profile', profile, '-Mode', mode],
      { env: { ...process.env, DSH_HOME: root }, encoding: 'utf8', timeout: 30000, windowsHide: true });
      if (result.error) throw result.error;
      assert.equal(result.status === 0, success, result.stderr);
    }
    const original = '\ufeff- id: vtsuite-library\r\n  config:\r\n    catalogPath: "资料"\r\n';
    writeFileSync(desktop, original);
    run('Enable');
    const expected = original + '- id: vtsuite-runtime-host\r\n  config:\r\n    tcEnabled: true\r\n    tmEnabled: true\r\n    allowReal: true\r\n';
    assert.equal(readFileSync(desktop, 'utf8'), expected);
    run('Enable');
    const backups = readdirSync(join(root, 'profiles', 'desktop')).filter(s => s.includes('.before-external-'));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(root, 'profiles', 'desktop', backups[0]), 'utf8'), original);
    run('Disable', dedicated);
    assert.match(readFileSync(standalone, 'utf8'), /allowReal: false/);
    assert.equal(readFileSync(desktop, 'utf8'), expected);

    const existing = '- id: vtsuite-runtime-host\n  config:\n    tcEnabled: false\n    allowReal: true # local\n- id: next\n  config: {}\n';
    writeFileSync(desktop, existing);
    run('Disable');
    assert.equal(readFileSync(desktop, 'utf8'), existing.replace('true', 'false'));
    const missingKey = existing.replace('    allowReal: true # local\n', '');
    writeFileSync(desktop, missingKey);
    run('Enable');
    assert.equal(readFileSync(desktop, 'utf8'), missingKey.replace('    tcEnabled', '    allowReal: true\n    tcEnabled'));
    for (const ambiguous of [existing + existing, existing.replace('tcEnabled', 'allowReal'), existing.replace('true', '"true"')]) {
      writeFileSync(desktop, ambiguous);
      run('Enable', 'desktop', false);
      assert.equal(readFileSync(desktop, 'utf8'), ambiguous);
    }
    writeFileSync(desktop, '[]\n');
    run('Enable');
    assert.match(readFileSync(desktop, 'utf8'), /^\s*- id: vtsuite-runtime-host/);
    writeFileSync(join(root, 'cordis.patch.yml'), existing);
    run('Disable', 'desktop', false);
    assert.match(readFileSync(desktop, 'utf8'), /allowReal: true/);
  });
