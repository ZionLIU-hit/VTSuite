import React from 'react';
import type { TelecommandController, TcState } from './controller.js';
import { displayCommandCode } from './bin-identity.js';
import { protocolStructures } from './protocol-structures.js';

export function selectedStructure(state: TcState) {
  return state.protocolDraft && protocolStructures(state.protocolDraft.commands)
    .find(g => g.preset && g.members.some(c => c.command_id === state.commandId));
}

export function PresetChoice({ controller, state, name }: { controller: TelecommandController; state: TcState; name: string }) {
  const group = selectedStructure(state);
  if (!group || group.members.length < 2 || state.reedit) return <strong>{name}</strong>;
  const showCodes = state.page === 'edit' || new Set(group.members.map(c => c.name)).size !== group.members.length;
  return <div className="vtc-preset-choice">
    <strong title={group.name}>{group.name}</strong>
    <select aria-label="切换预设" title={name} value={state.commandId} disabled={!!state.busy}
      onChange={e => {
        const id = e.target.value;
        if (state.page === 'generate') controller.openPreset(id);
        else {
          controller.patch({ selectedCommandIds: [id] });
          void controller.selectCommand(id, true, 'edit');
        }
      }}>
      {group.members.map(c => <option key={c.command_id} value={c.command_id}>
        {c.name}{showCodes ? ' · ' + displayCommandCode(c.command_id, true) : ''}
      </option>)}
    </select>
  </div>;
}
