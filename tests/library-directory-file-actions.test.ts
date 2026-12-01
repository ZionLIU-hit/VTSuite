import assert from 'node:assert/strict';
import test from 'node:test';
import { directoryFileActions } from '../packages/vtsuite-library-ui/src/directory-file-actions.js';

test('browse context actions follow detected telemetry document kind', () => {
  assert.deepEqual(directoryFileActions('set').map(action => action.intent), ['open', 'sources', 'export']);
  assert.deepEqual(directoryFileActions('protocol').map(action => action.intent), ['open', 'add-source', 'export']);
  assert.deepEqual(directoryFileActions('external').map(action => action.intent), ['open']);
  assert.deepEqual(directoryFileActions(null).map(action => action.intent), ['open']);
  assert.deepEqual(directoryFileActions('invalid').map(action => action.intent), ['open']);
  assert.equal(directoryFileActions('set').some(action => action.intent === 'add-source'), false);
  assert.equal(directoryFileActions('protocol').some(action => action.intent === 'sources'), false);
  assert.equal(directoryFileActions('external').some(action => action.intent === 'add-source'), false);
});
