// Produce the same v3 model and native snapshot as importing into a fresh model.
// No site configuration or application state is read or modified.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { nativeCommunicationSettings, parseSaved } from '../../packages/vtsuite-library/src/catalog/communication-settings.js';
import { importSplitFile } from '../../packages/vtsuite-library/src/catalog/split-settings.js';
import { splitFile } from '../../packages/vtsuite-library/src/catalog/split-runtime.js';

const [input, output] = process.argv.slice(2);
assert(input && output, 'Usage: node --import tsx tests/zlq-parity/project-routes.ts SIMULATION.json OUTPUT.json');
const bytes = (data: unknown) => Buffer.from(JSON.stringify(data, null, 2) + '\n');
const empty = { endpoints: [], envelopes: [] };
const fresh = parseSaved(bytes({ schemaVersion: 3, revision: 'migration', ...empty, pairs: [] }));
const { catalog } = importSplitFile(readFileSync(input, 'utf8'), empty);
const persisted = splitFile(catalog, fresh);
const interfaceConfigurations = nativeCommunicationSettings(parseSaved(bytes(persisted)));
const { routes, standard, dynamics } = interfaceConfigurations;
assert(standard.deleted && dynamics.deleted, 'A fresh model unexpectedly enables implicit interfaces');
assert(routes.every(r => r.mode === 'simulation' && r.host === '127.0.0.1'), 'Only loopback fixtures are allowed');
const controlRoutes = routes.filter(r => r.controlNode === 'VXWORKBB' || !r.controlPrefixHex);
assert.equal(controlRoutes.length, 7);
writeFileSync(output, bytes({ schemaVersion: 1, controlRoutes, persisted, routes, interfaceConfigurations }), { flag: 'wx' });
