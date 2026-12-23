import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { authoringSplit, AuthoringDivider } from '../packages/vtsuite-testing-ui/src/authoring-divider.js';

test('authoring navigator transfers width only within the available editor area', () => {
  const full = authoringSplit(1200, 800);
  assert.equal(full.stacked, false);
  assert.equal(full.fit(), 300);
  assert.equal(full.fit(462), 462);
  assert.equal(full.fit(-8), 220);
  const drawer = authoringSplit(680, 800);
  assert.equal(drawer.fit(462), 680 - 7 - 340);
  assert.equal(full.fit(462), 462);
  for (const width of [620, 660, 890, 1920]) {
    const grid = authoringSplit(width, 560);
    for (const proposed of [-1000, 100, 270, 1800]) {
      const left = grid.fit(proposed);
      assert.ok(left >= 220 && width - left - 7 >= 340);
    }
  }
});

test('a narrow editor splits vertically and reserves room for details', () => {
  const narrow = authoringSplit(600, 600);
  assert.equal(narrow.stacked, true);
  assert.equal(narrow.fit(), 192);
  assert.equal(narrow.fit(1000), 600 - 7 - 175);
  const tiny = authoringSplit(350, 180);
  assert.ok(tiny.fit() < 90);
  const grip = renderToStaticMarkup(React.createElement(AuthoringDivider));
  assert.match(grip, /role="separator" tabIndex="0" aria-label="调整步骤和过程判读列表与详情的分栏"/i);
});
