import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

test('header, checksum and padding share the packet editor without a separate settings dialog', async () => {
  const { outputFiles } = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { ProfessionalEditor } from './packages/vtsuite-telecommand-ui/src/professional-editor';
      import { ProtocolRoutes } from './packages/vtsuite-telecommand-ui/src/protocol-interface';
      export function render(packet_format, busy = false, scene = false) {
        const controller = { scrollPositions: new Map(), currentField: row => row.field };
        const state = {
          modelId: 'example', commandId: 'example', fields: [], removed: [], added: [], edits: {},
          fieldIdsByCommand: {}, commandPatch: {}, busy,
          definition: { packet_format, ...(packet_format === 'sunwise_control' && {metadata:{scene_template:scene, sunwise_control:{node:'VXWORK',function_id:221,interface_id:39,unit_id:11}}}), target_type: 'dynamics', parameters: [
            { packet_role: 'primary_apid', packet_bit_width: 11, fixed_value: 1, packet_fixed_value_configured: true },
            { packet_role: 'packet_data_length', packet_bit_width: 16, packet_field_automatic: true },
          ] },
        };
        return renderToStaticMarkup(
          <ProtocolRoutes.Provider value={{ routes: [], interfaceRevision: 'empty', loadError: '' }}>
            <ProfessionalEditor controller={controller} state={state}/>
          </ProtocolRoutes.Provider>
        );
      }` },
    bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.css': 'text' },
    define: { 'process.env.NODE_ENV': '"production"' },
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
  });
  const { render } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const markup = render('zlq');
  assert.doesNotMatch(markup, /发送目标|标准接口|动力学接口|读取接口中/);
  assert.match(markup, /<select disabled="" aria-label="发送接口"/);
  assert.match(markup, /<select disabled="" aria-label="封装"/);
  assert.match(markup, /<input aria-label="指令版本" value=""/);
  const card = markup.split('<legend>报文设置</legend>')[1].split('</section>')[0];
  assert.match(card, /<details class="vtc-zlq-advanced"><summary>固定包头<\/summary>/);
  assert.match(card, /包识别 HEX.*包数据长度<output>自动计算<\/output>.*<\/details>.*填充规则/);
  assert.equal(markup.match(/vtc-header-fixed/g)?.length, 1);
  assert.match(render('zlq', true), /<fieldset class="vtc-header-fixed" disabled/);
  assert.match(card, /帧头.*校验和.*填充/s);
  assert.match(render('tw2'), /包识别.*TW2 包尾校验/s);
  assert.doesNotMatch(render('tw2'), /高级设置/);
  assert.match(render('sunwise_control'), /协议模板<select[^>]*>.*主控源包.*自定义协议.*TW2 标准模板.*ZLQ 标准模板/s);
  assert.match(render('sunwise_control'), /仅编码业务字段.*VXWORK.*功能号.*接口号.*部件号/s);
  assert.match(render('sunwise_control'), /vtc-packet-section" hidden=""/);
  const control = render('sunwise_control');
  assert.match(control, /<input aria-label="功能号"[^>]+value="221".*?>DD 00<\/code>/);
  assert.match(control, /<input aria-label="接口号"[^>]+value="39".*?>27 00<\/code>/);
  assert.match(control, /<input aria-label="部件号"[^>]+value="11".*?>0B<\/code>/);
  assert.doesNotMatch(render('sunwise_control', false, true), /vtc-protocol-ids/);
  assert.doesNotMatch(render('custom'), /vtc-protocol-ids/);
  assert.match(render('custom'), /自定义协议.*填充规则/s);
  assert.doesNotMatch(render('custom'), /主控源包|TW2 包尾校验|zlq校验算法/);
  assert.doesNotMatch(render('tw2'), /vtc-header-fixed|vtc-zlq-advanced/);
});
