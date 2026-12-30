import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { transform } from 'esbuild';

test('telemetry explorer ships one disclosure glyph per state in a non-shrinking slot', async () => {
  // The client loads stylesheets as text. Check the string received by CSS
  // after JS decoding so a pasted JS-style Unicode escape cannot leak through.
  const source = await readFile(new URL('../packages/vtsuite-telemetry-ui/src/styles.css', import.meta.url), 'utf8');
  const { code } = await transform(source, { loader: 'text', format: 'esm', target: 'es2022' });
  const { default: css } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  assert.doesNotMatch(css, /\\u[0-9a-f]{4}/i);
  assert.match(css, /\.vtm-explorer details>summary::before\s*\{[^}]*content:\s*"▸"[^}]*flex:\s*0 0 1em/);
  assert.match(css, /\.vtm-explorer details\[open\]>summary::before\s*\{[^}]*content:\s*"▾"/);
});

test('the explorer owns vertical scrolling and keeps page rows at their natural height',async()=>{
  const css=await readFile(new URL('../packages/vtsuite-telemetry-ui/src/styles.css',import.meta.url),'utf8');
  assert.match(css,/\.vtm-explorer\s*\{[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/);
  assert.match(css,/\.vtm-explorer\s*>\s*\*[^{}]*\{[^}]*flex-shrink:\s*0/);
});
