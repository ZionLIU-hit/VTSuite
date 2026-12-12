import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { RECORDING_SUBDIRECTORY } from '../resource-kinds.js';
import { sourceRoot } from '../search/resources.js';
import type { Source } from '../types.js';

type RecordingSource = Pick<Source, 'type' | 'category' | 'displayName' | 'absolutePath'>;

export function experimentDataSource<T extends RecordingSource>(sources: readonly T[], projectRoot?: string): T | undefined {
  const directories = sources.filter(source => source.type === 'directory');
  const data = directories.filter(source => source.category === '试验数据');
  const projectData = projectRoot ? path.join(projectRoot, '数据') : undefined;
  return data.find(source => projectData && path.relative(projectData, source.absolutePath) === '')
    ?? data[0] ?? directories.find(source => source.displayName === '数据');
}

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
