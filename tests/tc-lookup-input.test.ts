import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ValueEditor, matchingLookupOptions } from '../packages/vtsuite-telecommand-ui/src/command-value-editor.js';
import { lookupCommit } from '../packages/vtsuite-telecommand-ui/src/lookup-input.js';
import { validateGenerationValues } from '../packages/vtsuite-telecommand-ui/src/workspace-actions.js';
import { ZlqHeaderInput } from '../packages/vtsuite-telecommand-ui/src/zlq-header-input.js';

const options = [{ label: '断开', value: 0 }, { label: '接通', value: 1 }, { label: '接通备用', value: '01' }];
const field = { name: '开关', input_type: '对查值', input_options: options, initial_value: 1 };
const address = { name: '地址', packet_role: 'destination_address', initial_value: 0x404 };
const render = (definition: Record<string, unknown>, value: unknown) => renderToStaticMarkup(
  React.createElement(ValueEditor, { field: definition, value, onChange() {}, onBits() {} }));

test('existing enum values display their label, including zero, without prefiltering the popup', () => {
  const html = render(field, 0);
  assert.match(html, /role="combobox"/);
  assert.match(html, /value="断开"/);
  assert.match(html, /清空参数 开关/);
  assert.doesNotMatch(html, /datalist/);
  assert.equal(matchingLookupOptions(options, ''), options);
  assert.deepEqual(matchingLookupOptions(options, '01　备用'), [options[2]]);
  assert.equal(lookupCommit(options, null, -1), undefined);
  assert.equal(lookupCommit(options, null, 0)?.value, 0);
});

test('ambiguous filters require explicit selection, and abandoning a filter does not edit the parameter', () => {
  const matches = matchingLookupOptions(options, '接');
  assert.equal(lookupCommit(matches, '接', -1), undefined);
  assert.equal(lookupCommit(matches, '接', 1)?.value, '01');
  assert.equal(lookupCommit(matches, '接通', -1)?.value, 1);
  assert.equal(lookupCommit(matches, '接通', 0, undefined, true), undefined);
  assert.equal(lookupCommit([{ label: '接通', value: 3 }, ...matches], '接通', -1), undefined);
  assert.equal(lookupCommit([], '未知', -1), undefined);
  assert.equal(lookupCommit([], '', -1), undefined);
  assert.equal(lookupCommit([options[0]], '断', -1)?.value, 0);
});

test('clearing a required parameter or header blocks generation even when there was an initial value', () => {
  assert.equal(validateGenerationValues([field, address], { 开关: 0 }), undefined);
  assert.match(validateGenerationValues([field], { 开关: '' })!, /必填/);
  assert.match(validateGenerationValues([address], { 地址: '' })!, /必填/);
  assert.equal(validateGenerationValues([{ ...field, required: false }], { 开关: '' }), undefined);
  assert.doesNotMatch(render(field, ''), /清空参数/);
  assert.doesNotMatch(render(address, ''), /清空目的地址/);
});

test('header lookup filters by padded HEX and label, still accepting manual values and zero', () => {
  const headers = [{ label: '飞控', value: 0x404 }, { label: '综2', value: 0x418 }];
  assert.match(render(address, 0x404), /飞控（0404）/);
  assert.deepEqual(matchingLookupOptions(headers, '0418 综', 16), [headers[1]]);
  assert.equal(lookupCommit([headers[1]], '综', -1, 16)?.value, 0x418);
  assert.equal(lookupCommit(headers, '0x0000', -1, 16)?.value, 0);
  assert.equal(lookupCommit([], '0A', -1, 8, true)?.value, 10);
  assert.equal(lookupCommit([], '100', -1, 8, true), undefined);
  assert.equal(lookupCommit(headers, '飞', 0, 16, true), undefined);
  assert.equal(lookupCommit(headers, '04', -1, 16, true), undefined);
  assert.equal(lookupCommit(headers, '0x04', -1, 16, true)?.value, 4);
  assert.equal(lookupCommit(headers, '04', -1, 16)?.value, 4);
});

test('fixed, automatic and read-only fields have no editable lookup or clear action', () => {
  for (const definition of [{ ...field, input_mode: 'fixed', fixed_value: 0 }, { ...field, packet_field_automatic: true }]) {
    assert.doesNotMatch(render(definition, 0), /combobox|<button/);
  }
  assert.doesNotMatch(render({ ...field, read_only: true }, 0), /<button/);
  const fixedHeader = renderToStaticMarkup(React.createElement(ZlqHeaderInput, {
    field: { ...address, input_mode: 'fixed' }, value: 0x404, onChange() {},
  }));
  assert.match(fixedHeader, /disabled/);
  assert.doesNotMatch(fixedHeader, /<button/);
});
