import type { Definition } from './controller.js';

export function createSearchMatcher(query: string) {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean);
  return (values: unknown[]) => {
    if (!terms.length) return true;
    const fields = values.map(value => String(value ?? '').toLocaleLowerCase());
    return terms.every(term => fields.some(field => field.includes(term)));
  };
}

export function telemetrySearch(query: string) {
  const matches = createSearchMatcher(query);
  return (definition: Definition) => matches([definition.id, definition.name,
    definition.variableName, definition.sourceSymbol, definition.subsystem, definition.packetName]);
}
