import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CommandControl, controlDraft } from './command-control.js';
import { bDestinations, catalogDraft, catalogEditArgs, catalogEditRoute, catalogFrames, saveCatalogEdit, type CatalogEdit, type CatalogValues } from './catalog-edit.js';
import { ProtocolRoutes } from './protocol-interface.js';
import { useTc } from './components.js';
import type { TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { routeLabel, type PendingRoute } from './pending.js';
import { RouteSelectors } from './route-selectors.js';
import type { RoutePair } from './route-pairs.js';
import { endpointId } from './route-defaults.js';
import { PacketHex } from './packet-hex.js';
import { packetFields } from './packet-fields.js';
import { suggestBinIdentity } from './bin-identity.js';

type EditProps = { controller: TelecommandController; edit: CatalogEdit };
function WirePreview({ controller, edit, draft, route }: EditProps & {
    draft: ReturnType<typeof catalogDraft>; route: PendingRoute }) {
  const [result, setResult] = useState<{ draft: typeof draft; route: PendingRoute; frames?: string[]; error?: string }>();
  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const data = await controller.request('catalog_edit', { action: 'preview', ...catalogEditArgs(edit, draft, route) },
          edit.model, abort.signal);
        if (!abort.signal.aborted) setResult({ draft, route, frames: catalogFrames(data, edit.original.resourceId) });
      } catch (e) {
        if (!abort.signal.aborted) setResult({ draft, route, error: e instanceof Error ? e.message : String(e) });
      }
    }, 200);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [controller, draft, edit, route]);
  const packet = useMemo(() => {
    if (!result?.frames || result.draft !== draft || result.route !== route) return;
    const wire = result.frames.join('').replaceAll(' ', '');
    const source = (edit.original.isB ? '001101' : '') + draft.hex;
    const datagramSizes = result.frames.map(frame => (frame.length + 1) / 3);
    const layout = packetFields({ target: route, semantics: draft.payloadSemantics, datagramSizes }, wire, source);
    return { wire, layout };
  }, [result, draft, route, edit.original.isB]);
  if (result?.draft !== draft || result.route !== route) return <small>正在计算报文…</small>;
  if (!result.frames || !packet) return <div className="vtc-form-error" role="alert">预览失败 · {result.error}</div>;
  const { frames } = result;
  return <>
    <div className="vtc-edit-line"><strong>最终报文 HEX</strong>
      <small>{frames.length} 帧 · {frames.reduce((sum, f) => sum + (f.length + 1) / 3, 0)} B</small></div>
    <PacketHex label="最终报文 HEX" hex={packet.wire} fields={packet.layout.wireFields}
      frames={packet.layout.frames} fallback={frames.join('\n')}/>
  </>;
}

export function CatalogEditDialog({ controller, edit }: EditProps) {
  const state = useTc(controller);
  const { original } = edit;
  const available = useContext(ProtocolRoutes);
  // A cached page can open before the first route request finishes. Once
  // displayed, keep the reviewed revision so a concurrent reroute fails closed.
  const snapshot = useRef(edit.routes);
  if (!snapshot.current.length && available.routes.length) snapshot.current = available.routes;
  const routes = snapshot.current;
  const saveButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.vtc-catalog-edit') ||
          !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat && !e.isComposing) saveButton.current?.click();
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);
  const [values, setValues] = useState<CatalogValues>(() => ({ ...original,
    hex: original.hex.replace(/\s/g, '').match(/.{1,2}/g)?.join(' ').toUpperCase() ?? '' }));
  const [partial, setPartial] = useState<RoutePair>();
  const update = (patch: Partial<CatalogValues>) => {
    if ('defaultInterfaceId' in patch || 'payloadSemantics' in patch || 'node' in patch)
      setPartial(undefined);
    if (state.error) controller.patch({ error: '' }, edit.model);
    setValues(old => ({ ...old, ...patch }));
  };
  const draft = useMemo(() => catalogDraft(edit, values, routes), [edit, values, routes]);
  const { hex, options, dirty, issue, selected, payloadSemantics } = draft;
  const { route: bound, assignment } = catalogEditRoute(draft, routes, available.preferences?.rules ?? []);
  const route = partial ? undefined : bound;
  const mainControl = route?.standardEnvelope === 'sunwise_control';
  const showControl = !!values.control || !!original.inherited ||
    (payloadSemantics === 'command_payload' && (mainControl || !route));
  const busy = !!state.busy;
  const locked = !original.editableMetadata;
  const typesLocked = locked || original.managedArtifact;
  const typeHint = original.managedArtifact ? '内容语义由生成记录管理。' : undefined;
  const suggestion = !locked && suggestBinIdentity(original.file?.name ?? '');
  const [review, setReview] = useState<'checked' | 'stale' | 'failed'>();
  const recheck = () => controller.work('核对指令', async id => {
    setReview(undefined);
    try {
      const data = await controller.request('catalog_edit', { action: 'open', resourceId: original.resourceId }, id);
      setReview(data.resourceId === original.resourceId && data.revision === original.revision &&
        data.payloadHash === original.payloadHash ? 'checked' : 'stale');
    } catch (e) {
      setReview('failed');
      throw e;
    }
  }, true, edit.model);
  const close = () => { if (!busy) controller.patch({ modal: null, error: '' }, edit.model); };
  const label = original.isB ? 'B 令原码' : payloadSemantics === 'full_datagram' ? '完整报文' : '指令码字';
  const title = '编辑指令' + (original.commandCode ? ' · ' + original.commandCode : '');
  const error = review === 'stale' ? '文件或工作集已变化，请关闭后重新打开指令。'
    : review === 'failed' ? '文件核对失败，请重新核对。' : partial?.endpoint && partial.envelope
      ? '所选接口与封装组合不可用，请重新选择。' : partial ? '请完整选择发送接口和封装。' : issue;
  return <Frame title={title} controller={controller} className="vtc-catalog-edit" onClose={close} footer={<>
    <small>仅更新工作集，保留原文件</small>
    <button type="button" disabled={busy} onClick={close}>取消</button>
    <button ref={saveButton} type="button" disabled={busy || !dirty || !!error} className="vtc-primary"
      onClick={() => void saveCatalogEdit(controller, edit, values, routes)}>保存</button>
  </>}>
    <div className="vtc-form-grid vtc-edit-identity">
      <label>指令编号<input readOnly={locked} disabled={busy} maxLength={48} value={values.commandCode ?? ''}
        placeholder={locked ? '—' : '可选，型号内唯一'} onChange={e => update({ commandCode: e.target.value })}/></label>
      <label>指令名称<input autoFocus disabled={busy} maxLength={160} value={values.name}
        onChange={e => update({ name: e.target.value })}/></label>
      <label>分类<input readOnly={locked} disabled={busy} maxLength={64} list="vtc-bin-groups" value={values.category ?? ''}
        placeholder={locked ? '—' : '可选'} onChange={e => update({ category: e.target.value })}/></label>
      <datalist id="vtc-bin-groups">{Array.from(new Set(edit.categories)).filter(Boolean).map(name => <option key={name} value={name}/>)}</datalist>
    </div>
    <div className="vtc-form-grid vtc-edit-routing">
      <label title={typeHint}>内容语义<select aria-label="BIN 内容语义" disabled={typesLocked || busy} value={payloadSemantics}
        onChange={e => update({ payloadSemantics: e.target.value,
          ...(e.target.value === 'full_datagram' && { control: undefined }) })}>
        <option value="command_payload">指令内容（按所选封装处理）</option>
        <option value="full_datagram">完整通信报文（不再封装）</option><option value="unknown">未确认</option>
      </select></label>
      <RouteSelectors options={options} active={route} mode="fields" disabled={busy} semantics={payloadSemantics}
        draft={partial} onDraft={setPartial} recommendedNode={values.node}
        placeholder={values.defaultInterfaceId && !selected ? '不可用，需重选' : !options.length ? '暂无兼容接口' : '按发送管理分配'}
        resetLabel="按发送管理分配" onReset={values.defaultInterfaceId || partial ? () => update({ defaultInterfaceId: '' }) : undefined}
        onChange={r => update({ defaultInterfaceId: endpointId(r),
          ...(!r.wrapStandard && { control: payloadSemantics === 'command_payload' ? original.control : undefined }) })}/>
    </div>
    {original.isB && <label>发送方向<select disabled={busy} value={values.node}
      onChange={e => update({ node: e.target.value })}>
      {Object.entries(bDestinations).map(([key, text]) => <option key={key} value={key}>{text} · {key}</option>)}
    </select></label>}
    {!routes.length && available.loadError && <div className="vtc-warning">读取接口失败，请关闭后刷新指令库。</div>}
    {route && <div className="vtc-edit-destination">{assignment} · {routeLabel(route, payloadSemantics)} · {
      route.mode === 'simulation' ? '仿真' : '真实设备'} · {route.host}:{route.port}
      {!values.defaultInterfaceId && <button type="button" disabled={busy}
        onClick={() => update({ defaultInterfaceId: endpointId(route) })}>固定当前组合</button>}</div>}
    {route && (!route.wrapStandard || payloadSemantics === 'full_datagram') && <div className="vtc-help">原样直发，不加帧头、前后缀或校验，不使用主控参数。</div>}
    {original.isB && route?.controlNode && route.controlNode !== values.node &&
      <div className="vtc-warning">所选接口与原发送方向不同，请核对目标地址。</div>}
    <label><span>{label}（HEX）{hex.length % 2 === 0 && !/[^A-F0-9]/.test(hex) &&
      <small>{hex.length / 2} B</small>}</span>
      <textarea aria-label={label + '（HEX）'} disabled={busy} spellCheck={false} rows={3}
        value={values.hex} onChange={e => update({ hex: e.target.value })}/></label>
    {error && <div className="vtc-form-error" role="alert">{error}</div>}
    {payloadSemantics === 'full_datagram' && original.control && <div className="vtc-help">保存完整通信报文时将清除本条主控参数。</div>}
    {showControl && route?.wrapStandard !== false && <details className="vtc-command-control" open={!!values.control || !!(mainControl && !route.controlDefaults)}>
      <summary>主控封装参数{!values.control && mainControl && route.controlDefaults ? ' · 沿用封装默认值' : ''}</summary>
      <CommandControl draft={values.control} inherited={original.inherited} disabled={busy}
        defaults={mainControl ? controlDraft(route.controlDefaults) : undefined}
        change={control => update({ control })}/>
      {route && !mainControl && values.control && <div className="vtc-help">当前封装不使用主控参数。</div>}
    </details>}
    {!error && (payloadSemantics === 'unknown' ? <small>请确认内容语义后预览报文。</small>
      : route ? <WirePreview controller={controller} edit={edit} draft={draft} route={route}/>
      : <small>请选择发送接口和封装以预览报文。</small>)}
    <div className="vtc-edit-line vtc-edit-source">
      <span title={original.file?.path}>{original.file?.name ?? original.resourceId}</span>
      {suggestion && <button type="button" disabled={busy} onClick={() => update({ commandCode: suggestion.commandCode,
        name: suggestion.commandName, category: suggestion.category })}>按文件名填写</button>}
    </div>
    {(original.sourceCommandId || original.node) && <div className="vtc-help">原始编号 {original.sourceCommandId || '—'}
      {original.node && ' · 原节点 ' + original.node}</div>}
    <div className="vtc-edit-line">
      <small title={original.payloadHash}>{review === 'checked' ? '已核对 · ' : ''}
        {original.payloadHash ? '工作集 SHA-256 ' + original.payloadHash.slice(0, 12) + '…' : '未读取到 SHA-256'}
        {original.file && ' · ' + original.file.size + ' 字节'}</small>
      <button type="button" disabled={busy || review === 'stale'} onClick={() => void recheck()}>重新核对</button>
    </div>
  </Frame>;
}
