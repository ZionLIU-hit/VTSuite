import type { Definition } from './controller.js';

export function telemetrySearch(query: string) {
  const terms = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (!terms.length) return () => true;
  return (definition: Definition) => {
    const fields = [definition.id, definition.name, definition.variableName,
      definition.sourceSymbol, definition.subsystem, definition.packetName]
      .map(value => String(value ?? '').toLocaleLowerCase());
    return terms.every(term => fields.some(field => field.includes(term)));
  };
}
