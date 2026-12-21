import React, { useEffect, useRef, useState } from 'react';
import type { PendingRoute } from './pending.js';
import { availableBindings, endpointLabel, envelopeLabel, pairOf, resolvePair, routeChoices, type RoutePair } from './route-pairs.js';

type Dimension = keyof RoutePair;
type Props = {
  options: PendingRoute[]; active?: PendingRoute; onChange(route: PendingRoute): void;
  onReset?(): void; resetLabel?: string; recommendedNode?: string; label?: string;
  semantics?: string; placeholder?: string; disabled?: boolean; mode?: 'inline' | 'fields' | 'cells';
  // A full editor may keep the incomplete pair inline and block save until it
  // resolves. In a live send table the existing binding stays untouched instead.
  draft?: RoutePair; onDraft?(draft: RoutePair): void;
  // In a step editor the user picks the destination first, then its framing.
  restrictEnvelopes?: boolean;
};

const fields = { endpoint: '发送接口', envelope: '封装' };

export function RouteSelectors(props: Props) {
  const { active, disabled, recommendedNode, semantics, label, mode = 'inline' } = props;
  const [pending, setPending] = useState<{ dimension: Dimension; value: string; revision: string }>();
  const dialog = useRef<HTMLDialogElement>(null);
  const options = availableBindings(props.options);
  const revision = options[0]?.revision ?? '';
  const pair = props.draft ?? pairOf(active);
  const envelopes = props.restrictEnvelopes && pair.endpoint
    ? options.filter(r => pairOf(r).endpoint === pair.endpoint) : options;
  const transient = mode === 'cells' && !!props.onReset;
  const tooltip = mode === 'cells' ? ' · 临时选择，永久设置请用「编辑指令」' : '';
  const choose = (dimension: Dimension, value: string) => {
    if (value === '__reset__') { props.onReset?.(); return; }
    const next = { ...pair, [dimension]: value };
    const route = resolvePair(options, next);
    if (!route && props.restrictEnvelopes && dimension === 'endpoint') {
      const compatible = options.filter(r => pairOf(r).endpoint === value);
      const defaults = compatible.filter(r => r.isEndpointDefault);
      const preferred = defaults.length === 1 ? defaults[0] : compatible.length === 1 ? compatible[0] : undefined;
      if (preferred && resolvePair(compatible, pairOf(preferred)) === preferred) {
        props.onChange(preferred);
        return;
      }
    }
    if (route) { props.onChange(route); return; }
    // No compatible pair: make the missing choice explicit. Do not silently
    // change the user's endpoint (especially simulation vs real) or framing.
    if (props.onDraft) { props.onDraft({ ...pairOf(), [dimension]: value }); return; }
    setPending({ dimension, value, revision });
  };
  const title = (dimension: Dimension, r: PendingRoute) => dimension === 'endpoint'
    ? endpointLabel(r) + ' · ' + r.host + ':' + r.port + (r.mode === 'real' ? ' · 真实设备' : ' · 仿真')
    : envelopeLabel(r, semantics);
  const text = (dimension: Dimension, r: PendingRoute) => dimension === 'endpoint'
    ? endpointLabel(r) + (recommendedNode && r.controlNode === recommendedNode ? ' · 推荐' : '')
    : envelopeLabel(r, semantics);
  const selector = (dimension: Dimension) => {
    const choices = dimension === 'envelope' ? envelopes : options;
    const selected = choices.find(r => pairOf(r)[dimension] === pair[dimension]);
    const heading = fields[dimension];
    const select = <select disabled={disabled || (!choices.length && !props.onReset)}
      aria-label={heading + (label ? ' ' + label : '')} value={selected ? pair[dimension] : ''}
      title={selected ? title(dimension, selected) + tooltip : props.placeholder ?? heading}
      onChange={e => choose(dimension, e.target.value)}>
      {!selected && <option value="" disabled>{props.draft ? '请选择' + heading :
        props.placeholder ?? (choices.length ? mode === 'fields' ? '选择' + heading : dimension === 'endpoint' ? '选接口' : '选封装' : '无可用' + heading)}</option>}
      {props.onReset && <option value="__reset__">{props.resetLabel ?? '恢复默认分配'}</option>}
      {routeChoices(choices, dimension).map(([key, r]) =>
        <option key={key} value={key} title={title(dimension, r)}>{text(dimension, r)}</option>)}
    </select>;
    return mode === 'fields' ? <label>{heading}{select}</label> : select;
  };
  const matching = pending && pending.revision === revision
    ? options.filter(r => pairOf(r)[pending.dimension] === pending.value) : [];
  const showing = !!pending && !!matching.length && !disabled;
  useEffect(() => {
    const el = dialog.current;
    if (showing && el) {
      el.showModal();
      return () => el.close();
    }
    if (pending) setPending(undefined);
  }, [showing, pending]);
  const other = pending?.dimension === 'endpoint' ? 'envelope' : 'endpoint';
  const confirm = pending && showing && <dialog className="vtc-route-confirm" ref={dialog}
    onKeyDown={e => e.stopPropagation()} onCancel={() => setPending(undefined)}
    aria-label={'请选择' + fields[other]}>
    <strong>请选择{fields[other]}</strong>
    <p>{title(pending.dimension, matching[0])}</p>
    {matching.map(r => <button type="button" key={pairOf(r)[other]} onClick={() => {
      setPending(undefined);
      props.onChange(r);
    }}>{title(other, r)}</button>)}
    <button type="button" onClick={() => setPending(undefined)}>取消</button>
  </dialog>;
  if (mode === 'cells') {
    const stop = (event: React.SyntheticEvent) => event.stopPropagation();
    const events = { onClick: stop, onDoubleClick: stop, onKeyDown: stop, 'data-temporary': transient || undefined };
    return <>
      <td className="vtc-route" {...events}>{selector('endpoint')}{confirm}</td>
      <td className="vtc-route" {...events}>{selector('envelope')}</td>
    </>;
  }
  if (mode === 'fields') return <>{selector('endpoint')}{selector('envelope')}{confirm}</>;
  return <div className="vtc-route-pair">{selector('endpoint')}{selector('envelope')}{confirm}</div>;
}
