import { app } from 'electron';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

// The portable copy owns its profile, catalog, logs and single-instance lock.
const data = join(dirname(process.execPath), 'data');
const browser = join(data, 'browser');
mkdirSync(browser, { recursive: true });
app.setPath('userData', browser);
app.setPath('sessionData', browser);
process.env.DSH_HOME = data;
process.env.LOCALAPPDATA = join(data, 'local');
process.env.APPDATA = join(data, 'roaming');
process.env.DSH_DESKTOP_UPDATE_JOURNAL_DIR = join(data, 'journal');
