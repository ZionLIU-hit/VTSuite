import React, { useMemo, useState } from 'react';
import { PickerCatalog } from '../../vtsuite-telecommand-ui/src/picker-catalog.js';
import { choices, mergePicks, type PickerItem } from './command-choices.js';
import { Dialog } from './components.js';
import type { EditorResources } from './step-editor.js';
import type { CatalogCommand } from './command-shelf.js';

export type CommandActions = {
  toolbar: boolean;
  targets: Map<number, (item: PickerItem) => void>;
  remember(keys: string[], protocolId?: string): void;
  protocolId?: string;
  selectProtocol(id: string): void;
  closeToolbar(): void;
  insert(items: PickerItem[]): void;
};

const empty: CatalogCommand[] = [];
const index = (items: PickerItem[]) => new Map(items.map(item => [item.key, item]));

export function CommandDialog({ resources, rows, initialBin, fill, close }: {
  resources: EditorResources; rows?: CatalogCommand[]; initialBin?: boolean;
  fill?(item: PickerItem): void; close(): void;
}) {
  const [bin, setBin] = useState(!!initialBin);
  const [keys, setKeys] = useState<string[]>([]);
  const commands = choices(rows ?? resources.catalog?.rows ?? empty);
  const bins = choices(resources.bins);
  const commandIndex = useMemo(() => index(commands), [commands]);
  const binIndex = useMemo(() => index(bins), [bins]);
  const current = bin ? binIndex : commandIndex;
  const selected = keys.map(key => commandIndex.get(key) ?? binIndex.get(key))
    .filter((item): item is PickerItem => !!item);
  const stale = selected.length !== keys.length;
  const actions = resources.commandActions;
  const insert = actions?.insert;
  const loading = resources.loadingFiles || (!bin && resources.catalog?.loading);
  const error = resources.fileError || (!bin ? resources.catalog?.error : undefined);
  const disabled = !!(loading || error || stale);
  const single = !!fill && keys.length === 1 && current.has(keys[0]);
  const primaryFill = single && !actions?.toolbar;
  const counts = [keys.filter(key => commandIndex.has(key)).length, keys.filter(key => binIndex.has(key)).length];
  const activate = (item?: PickerItem) => {
    if (disabled || !item || !fill) return;
    close();
    fill(item);
  };
  return <Dialog title="选择指令" className="vt-test-command-dialog" wide close={close} actions={<>
    <span role="status">{stale ? '指令库已变化，请清空后重新选择' : !fill ? '当前未选中发令步骤，可插入新步骤' : null}</span>
    {keys.length > 0 && <button onClick={() => setKeys([])}>清空选择</button>}
    <button onClick={close}>取消</button>
    <button disabled={disabled || !single} className={primaryFill ? 'vt-test-primary' : ''}
      onClick={() => activate(selected[0])}>填入当前步骤</button>
    {insert && <button className={primaryFill ? '' : 'vt-test-primary'}
      disabled={disabled || !keys.length} onClick={() => {
        if (disabled || !keys.length) return;
        insert(selected);
        close();
      }}>批量插入为步骤 ({keys.length})</button>}
  </>}>
    <div className="vt-test-command-tabs" role="group" aria-label="指令类型">
      <button aria-pressed={!bin} onClick={() => setBin(false)}>协议指令{counts[0] ? ' (' + counts[0] + ')' : ''}</button>
      <button aria-pressed={bin} onClick={() => setBin(true)}>BIN 指令{counts[1] ? ' (' + counts[1] + ')' : ''}</button>
      {!bin && actions && resources.protocols.length > 0 && (!actions.protocolId || resources.protocols.length > 1) &&
        <select aria-label="遥控协议文件" value={actions.protocolId ?? ''}
          disabled={!!resources.loadingFiles || counts[0] > 0}
          title={counts[0] ? '清空已选协议指令后可切换协议文件' : undefined}
          onChange={event => actions.selectProtocol(event.target.value)}>
          {!actions.protocolId && <option value="" disabled>选择遥控协议文件</option>}
          {resources.protocols.map(file => <option key={file.id} value={file.id}>{file.label}</option>)}
        </select>}
      {resources.refreshFiles && <button disabled={!!loading} onClick={() => { setKeys([]); resources.refreshFiles?.(); }}>刷新</button>}
    </div>
    <PickerCatalog key={bin ? "bin" : actions?.protocolId} bin={bin} items={bin ? bins : commands}
      selected={keys.filter(key => current.has(key))} loading={loading} error={error}
      onSelection={next => setKeys(old => mergePicks(old, next, current))}
      onActivate={key => activate(current.get(key))}/>
  </Dialog>;
}
