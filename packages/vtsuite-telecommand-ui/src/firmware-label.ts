import { uiResourceId, type UiSource } from '../../vtsuite-library-ui/src/remote.js';
import type { TcState } from './controller.js';

type FirmwareSource = Pick<UiSource, 'id' | 'sourceId' | 'type' | 'modelId' | 'displayName' | 'absolutePath'>;

export function firmwareLabel(path: string, displayName = '') {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const file = parts.at(-1) ?? '';
  const alias = displayName.trim();
  if (alias && alias.toLowerCase() !== file.toLowerCase()) return alias;
  // Different builds are often all named a.out.
  if (!/^a\.out$/i.test(file)) return file;
  const depth = /^(固件库|固件与符号|firmware)$/i.test(parts.at(-2) ?? '') ? 3 : 2;
  return parts.slice(-depth).join(' / ');
}

export function currentFirmware(sources: readonly FirmwareSource[], state: Pick<TcState, 'modelId' | 'firmwareId' | 'firmwareInfo'>) {
  const { modelId, firmwareId, firmwareInfo: info } = state;
  if (!firmwareId) return;
  const source = sources.find(s => s.modelId === modelId && s.type === 'file' &&
    (uiResourceId(s.id) === firmwareId || (s.sourceId && uiResourceId(s.sourceId) === firmwareId)));
  const firmware = info?.firmware;
  const path = source?.absolutePath || firmware?.original_file_path || info?.file?.name || firmware?.file_name || '';
  const name = firmwareLabel(path, source?.displayName) || firmware?.firmware_name || firmware?.name || '当前固件';
  return { name, title: path && path !== name ? name + '\n' + path : name };
}
