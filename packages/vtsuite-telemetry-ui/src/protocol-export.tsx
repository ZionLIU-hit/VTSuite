import React, { useState } from 'react';
import type { Definition, TelemetryController, TmState } from './controller.js';
import { formatFromFilename, protocolFilename, protocolFormats, type ProtocolFormat } from './protocol-exchange.js';
import { initialSaveLocation } from './save-locations.js';

const mainFormats = ['json', 'xml', 'xlsx'] as const;
const nameOf = (item: Definition) => item.groupName || item.protocol?.protocolName || item.originalFilename || item.sourceId;
const filename = (value: string) => value.split(/[\\/]/).pop()!.replace(/\.(json|xml|xls|xlsx|docx)$/i, '')
  .replace(/[<>:"/\\|?*]/g, '_').trim() || 'telemetry';

export function ProtocolExport({ controller, state, modal }: {
  controller: TelemetryController; state: TmState; modal: NonNullable<TmState['modal']>;
}) {
  const protocol = modal.protocol;
  const files = modal.chooseFile ? state.resources.filter(item =>
    /\.json$/i.test(item.name ?? item.path ?? '') && item.telemetryKind !== 'external') : [];
  const isSet = protocol.documentType === 'vtm.protocol-set';
  const sources: Definition[] = isSet ? protocol.sources ?? [] : [];
  const library = controller.library.getSnapshot();
  const directories = library.sources.filter(s => s.modelId === state.modelId && s.exists && s.type === 'directory');
  const rootName = filename(modal.name || protocol.protocolSetName || protocol.protocolName || 'telemetry');
  const [format, setFormat] = useState<ProtocolFormat>(modal.packetId ? 'xlsx' : 'json');
  const [sid, setSid] = useState<string>(modal.protocolSourceId);
  const [packetId, setPacket] = useState<string>(modal.packetId);
  const source = sources.find(item => item.sourceId === sid);
  const packets: Definition[] = (isSet ? source?.protocol : protocol)?.telemetryModel?.packets ?? [];
  const packet = packets.find(item => item.id === packetId);
  const initial = initialSaveLocation(directories, state.saveLocations, 'export', '');
  const [directory, setDirectory] = useState(initial.sourceId);
  const [custom, setCustom] = useState<string>();
  const [overwrite, setOverwrite] = useState(false);
  const [exists, setExists] = useState(false);
  const fullSet = isSet && !sid;
  const fileBase = packet ? filename(packet.name || packet.id) : source ? filename(nameOf(source)) : rootName;
  const file = custom ?? (modal.resourceId ? protocolFilename(initial.relativePath + fileBase + (format === 'json' ? '-导出' : ''), format) : '');
  const reset = () => { setOverwrite(false); setExists(false); };
  const changeFormat = (next: ProtocolFormat) => {
    if (next !== 'json' && fullSet && sources.length === 1) setSid(sources[0].sourceId);
    setFormat(next);
    if (custom != null) setCustom(protocolFilename(custom, next));
    reset();
  };
  const invalid = !modal.resourceId || (isSet && !source && (sid || format !== 'json')) || (packetId && !packet);
  const close = () => controller.patch({ modal: null, error: '' }, state.modelId);
  const submit = () => controller.run('导出协议', async () => {
    const saveTo = { sourceId: directory, relativePath: protocolFilename(file.trim(), format) };
    try {
      const response = await controller.request('tm.protocol.export', {
        resourceId: modal.resourceId, saved: true, version: modal.version, protocolSourceId: sid || undefined,
        packetId: packetId || undefined, saveTo, overwrite, ...(format === 'telemetryProtocol' ? { xmlFormat: format } : {}),
      }, state.modelId);
      await controller.rememberSaveLocation('export', directory, saveTo.relativePath, state.modelId);
      controller.patch({ notice: '已导出 ' + (response.file?.path ?? saveTo.relativePath), modal: null }, state.modelId);
    } catch (error) {
      if (/FILE_EXISTS|已存在/.test(String(error))) setExists(true);
      throw error;
    }
  });
  const busy = !!state.busy;
  return <div className="vtm-modal-backdrop">
    <section className="vtm-modal vtm-export" role="dialog" aria-modal="true" aria-label="导出遥测协议">
      <header><strong>导出遥测协议</strong>
        {modal.chooseFile ? <select aria-label="选择待导出的 JSON 协议" value={modal.resourceId ?? ''} disabled={busy}
          onChange={e => void controller.openExport(e.target.value, '', '', true)}>
          <option disabled value="">{files.length ? '选择 JSON 协议' : '暂无已登记的 JSON 协议'}</option>
          {modal.resourceId && !files.some(f=>f.resourceId===modal.resourceId) && <option value={modal.resourceId}>{modal.name}</option>}
          {files.map(item => <option key={item.resourceId} value={item.resourceId} title={item.path}>{item.relativePath || item.name || item.displayName}</option>)}
        </select> : <span title={modal.name}>{rootName}</span>}
        <button disabled={busy} aria-label="关闭" onClick={close}>×</button></header>
      {modal.resourceId && <div className="vtm-modal-body">
        <div className="vtm-export-formats" role="group" aria-label="导出格式">
          {mainFormats.map(key => <button key={key} disabled={busy} aria-pressed={format === key}
            onClick={() => changeFormat(key)}>{key.toUpperCase()}</button>)}
          <select disabled={busy} aria-label="其他格式" value={mainFormats.some(key => key === format) ? '' : format}
            onChange={event => changeFormat(event.target.value as ProtocolFormat)}>
            <option value="" disabled>其他格式</option>
            {protocolFormats.slice(3).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
          </select>
        </div>
        {isSet && <label>协议来源<select disabled={busy} value={sid} onChange={event => {
          setSid(event.target.value); setPacket(''); setCustom(undefined); reset();
        }}>
          <option value="" disabled={format !== 'json'}>{format === 'json' ? '完整协议集' : '选择协议来源'}</option>
          {sources.map(item => <option key={item.sourceId} value={item.sourceId}>{nameOf(item)}</option>)}
        </select></label>}
        {(!!packets.length || !!packetId) && <label>分包<select disabled={busy} value={packetId} onChange={event => {
          setPacket(event.target.value); setCustom(undefined); reset();
        }}>
          <option value="">全部分包</option>
          {packets.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
        </select></label>}
        <label>保存目录<select disabled={busy} value={directory} onChange={e => { setDirectory(e.target.value); reset(); }}>
          {!directories.length && <option value="">请先登记资料目录</option>}
          {directories.map(s => <option key={s.id} value={s.id} title={s.absolutePath}>{s.displayName || s.absolutePath}</option>)}
        </select></label>
        <label>文件名<input value={file} disabled={busy} onChange={event => {
          const next = event.target.value;
          setCustom(next); setFormat(formatFromFilename(next, format)); reset();
        }} onBlur={() => { if (custom?.trim()) setCustom(protocolFilename(custom.trim(), format)); }}/></label>
        {exists && <label className="vtm-inline-check"><input type="checkbox" checked={overwrite} disabled={busy}
          onChange={e => setOverwrite(e.target.checked)}/>覆盖同名文件</label>}
      </div>}
      {state.error && <div role="alert" className="vtm-error">{state.error}</div>}
      <footer><button disabled={busy} onClick={close}>取消</button>
        {modal.resourceId && <button className="vtm-confirm-action" disabled={busy || !!invalid || !directory || !file.trim() || (exists && !overwrite)}
          onClick={() => void submit()}>导出 {format === 'telemetryProtocol' ? 'XML' : format.toUpperCase()}</button>}</footer>
    </section>
  </div>;
}
