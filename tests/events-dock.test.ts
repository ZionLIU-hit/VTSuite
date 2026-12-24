import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EventDock, eventBounds, resizeEventHeight } from '../packages/vtsuite-events/src/event-dock.js';

const main = { left: 272, right: 1070, top: 42, bottom: 750 };
const sidebar = { left: 0, right: 270, top: 0, bottom: 750 };
const explorer = { ...sidebar, left: 56 };
const anchor = { ...main, top: 530 };

test('the event dock spans the explorer and main without covering the icon rail or Agent', () => {
  assert.deepEqual(eventBounds(anchor, main, sidebar, explorer),
    { left: 56, top: 530, width: 1014, height: 220, reserve: 220 });
  const collapsed = { ...anchor, top: main.bottom - 36 };
  assert.deepEqual(eventBounds(collapsed, main, sidebar, explorer),
    { left: 56, top: 714, width: 1014, height: 36, reserve: 36 });
  assert.equal(eventBounds(anchor, main, sidebar, { ...explorer, bottom: 530 }).reserve, 220);
});

test('collapsed, absent and detached sidebars do not leave an invisible gutter', () => {
  const narrow = { left: 0, right: 475, top: 25, bottom: 360 };
  const log = { ...narrow, top: 230 };
  const expected = { left: 0, top: 230, width: 475, height: 130, reserve: 0 };
  assert.deepEqual(eventBounds(log, narrow), expected);
  assert.deepEqual(eventBounds(log, narrow, sidebar, explorer), expected);
  assert.deepEqual(eventBounds(anchor, main, sidebar, { ...explorer, left: 0, right: 0 }),
    { left: main.left, top: 530, width: 798, height: 220, reserve: 0 });
  assert.equal(eventBounds({ ...log, top: 330, bottom: 460 }, narrow).top, 230);
  assert.deepEqual([80, 168.75, 700].map(resizeEventHeight), [120, 169, 420]);
});

test('hidden retained workspaces do not reserve a second row or show a second timeline', () => {
  const dock = (active: boolean, collapsed: boolean) => renderToStaticMarkup(React.createElement(EventDock, {
    active, collapsed, height: 246, children: '事件列表',
  }));
  assert.equal(dock(false, false), '');
  assert.match(dock(true, true), /height:36px.*is-collapsed/);
  assert.match(dock(true, false), /height:246px.*aria-label="运行记录"/);
});
