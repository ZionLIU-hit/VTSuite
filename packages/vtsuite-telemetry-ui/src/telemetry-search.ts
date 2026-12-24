import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import type { Definition } from './controller.js';

export { createSearchMatcher };

export function telemetrySearch(query: string) {
  const matches = createSearchMatcher(query);
  return (definition: Definition) => matches([definition.id, definition.name,
    definition.variableName, definition.sourceSymbol, definition.subsystem, definition.packetName,
    definition.sourceName, definition.identity?.sourceId, definition.identity?.packetId, definition.unit]);
}
