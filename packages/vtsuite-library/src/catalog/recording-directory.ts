import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { RECORDING_SUBDIRECTORY } from '../resource-kinds.js';
import { sourceRoot } from '../search/resources.js';
import type { Source } from '../types.js';

type RecordingSource = Pick<Source, 'type' | 'category' | 'displayName' | 'absolutePath'>;

export { experimentDataSource } from '../resource-kinds.js';

export async function recordingDirectory(source: RecordingSource, signal: AbortSignal, create = false) {
  const root = await sourceRoot(source, signal);
  const destination = path.join(root, RECORDING_SUBDIRECTORY);
  if (create) {
    await mkdir(destination).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
  }
  return sourceRoot({ absolutePath: destination, type: 'directory' }, signal);
}
