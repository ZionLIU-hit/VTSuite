import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

test('fixed ZLQ fields and padding stay in a single disclosure within the packet card', async () => {
  const { outputFiles } = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { ProfessionalEditor } from './packages/vtsuite-telecommand-ui/src/professional-editor';
      export function render(packet_format, busy = false) {
        const controller = { scrollPositions: new Map(), currentField: row => row.field };
        const state = {
          modelId: 'example', commandId: 'example', fields: [], removed: [], added: [], edits: {},
          fieldIdsByCommand: {}, commandPatch: {}, busy,
          definition: { packet_format, parameters: [
            { packet_role: 'primary_apid', packet_bit_width: 11, fixed_value: 1, packet_fixed_value_configured: true },
            { packet_role: 'packet_data_length', packet_bit_width: 16, packet_field_automatic: true },
          ] },
        };
        return renderToStaticMarkup(<ProfessionalEditor controller={controller} state={state}/>);
      }` },
    bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.css': 'text' },
    define: { 'process.env.NODE_ENV': '"production"' },
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
  });
  const { render } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const markup = render('zlq');
  const card = markup.split('<legend>报文设置</legend>')[1].split('</section>')[0];
  assert.match(card, /<details class="vtc-zlq-advanced"><summary>固定包头、填充与校验范围<\/summary>/);
  assert.match(card, /包识别 HEX.*包数据长度<output>自动计算<\/output>.*填充规则.*<\/details>/);
  assert.equal(markup.match(/vtc-header-fixed/g)?.length, 1);
  assert.match(render('zlq', true), /<fieldset class="vtc-header-fixed" disabled/);
  assert.doesNotMatch(render('tw2'), /vtc-header-fixed|vtc-zlq-advanced/);
});
