import React, { useEffect, useRef } from 'react';
import { fieldInsertion, type FieldEdge, type FieldOrder } from './field-order.js';
import type { FieldRow } from './controller.js';

type Drag = { id:string; element:HTMLElement; marker?:HTMLElement };
const format = 'application/x-vtsuite-protocol-field';

export function useFieldDrag(order:FieldOrder, scope:string,
  move:(source:string, target:string, edge:FieldEdge) => void) {
  const active = useRef<Drag>();
  const clear = () => {
    if (active.current) {
      active.current.element.removeAttribute('data-field-moving');
      active.current.marker?.removeAttribute('data-field-insert');
      active.current = undefined;
    }
  };
  useEffect(() => {
    document.addEventListener('dragend', clear);
    document.addEventListener('drop', clear);
    return () => {
      clear();
      document.removeEventListener('dragend', clear);
      document.removeEventListener('drop', clear);
    };
  }, [scope]);

  function grip(row:FieldRow, name:string) {
    const slot = order.get(row.fieldId);
    if (!slot || slot.group.length < 2) return null;
    return <button className="vtc-field-grip" type="button" draggable aria-label={'拖动排序 ' + name}
      title="拖动调整参数顺序，也可按 Ctrl + ↑ / ↓" onDragStart={event => {
        clear();
        const element = event.currentTarget.closest('tr')!;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(format, row.fieldId);
        active.current = {id:row.fieldId, element};
        element.dataset.fieldMoving = 'true';
      }} onDragEnd={clear}>
      <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
        <path d="M1 1h3v3H1zM6 1h3v3H6zM1 7h3v3H1zM6 7h3v3H6zM1 13h3v3H1zM6 13h3v3H6z"/>
      </svg>
    </button>;
  }

  function locate(event:React.DragEvent<HTMLElement>) {
    const drag = active.current;
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    const row = (event.target as HTMLElement).closest<HTMLElement>('tr[data-field-id]');
    const target = row?.dataset.fieldId;
    const box = row?.getBoundingClientRect();
    const edge = box && event.clientY >= box.top + box.height / 2 ? 'after' : 'before';
    if (drag.marker !== row) drag.marker?.removeAttribute('data-field-insert');
    if (row && target && fieldInsertion(order, drag.id, target, edge)) {
      drag.marker = row;
      row.dataset.fieldInsert = edge;
      return {source:drag.id, target, edge} as const;
    }
    drag.marker?.removeAttribute('data-field-insert');
  }

  const events: React.HTMLAttributes<HTMLDivElement> = {
    onDragOver(event) {
      if (!active.current) return;
      event.dataTransfer.dropEffect = locate(event) ? 'move' : 'none';
    },
    onDragLeave(event) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      active.current?.marker?.removeAttribute('data-field-insert');
    },
    onDrop(event) {
      if (!active.current) return;
      const insert = locate(event);
      clear();
      if (insert && event.dataTransfer.getData(format) === insert.source) move(insert.source, insert.target, insert.edge);
    },
  };
  return {grip, events};
}
