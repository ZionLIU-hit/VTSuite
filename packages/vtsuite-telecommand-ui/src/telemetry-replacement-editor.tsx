import { ReplacementTable } from './special-tables.js';
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TcState, TelecommandController } from './controller.js';
import { compileReplacement, replacementName, type ReplacementRow } from './telemetry-replacement.js';
import styles from './parameter-injection.css';

interface Props { controller: TelecommandController; state: TcState }
export function TelemetryReplacement({ controller, state }: Props) {
  const key = JSON.stringify([state.modelId, state.protocol?.resourceId, state.protocol?.version, state.commandId]);
  return <ReplacementRows key={key} controller={controller} state={state}/>;
}

function ReplacementRows({ controller, state }: Props) {
  const [rows, setRows] = useState<(ReplacementRow & { id: number })[]>(() => {
    const seed = state.specialSnapshot?.rows;
    return seed && state.values[replacementName] && compileReplacement(seed).hex === state.values[replacementName]
      ? seed.map((row, index) => ({ ...row, id: index + 1 })) : [];
  });
  const hadInput = useRef(false);
  const encoded = useMemo(() => compileReplacement(rows), [rows]);
  const stored = state.values[replacementName];
  const disabled = !!state.busy || !!state.modal;
  useLayoutEffect(() => {
    const current = controller.getSnapshot();
    if (current.modelId !== state.modelId || current.commandId !== state.commandId || current.protocol?.resourceId !== state.protocol?.resourceId) return;
    const cleared = hadInput.current && stored === undefined;
    hadInput.current = stored !== undefined;
    if (cleared && rows.length) { setRows([]); return; }
    if (encoded.hex) {
      controller.patch({ specialSnapshot: { revision: '', rows: rows.map(({ address, length, offset }) => ({ address, length, offset })) } });
    } else if (current.specialSnapshot) controller.patch({ specialSnapshot: undefined });
    if (stored !== encoded.hex && (rows.length || stored !== undefined)) controller.setValue(replacementName, encoded.hex);
  }, [controller, stored, state.modelId, state.commandId, state.protocol?.resourceId, encoded.hex, rows]);

  return <><style>{styles}</style><ReplacementTable rows={rows} setRows={setRows} encoded={encoded} disabled={disabled}/></>;
}
