import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import type { CatalogBranch } from './catalog-folders.js';

// Search the loaded index only. Never use a display name as a folder identity.
export function findCatalogFolders(tree: Map<string, CatalogBranch>, query: string, limit: number) {
  const matches = createSearchMatcher(query.replaceAll('\\', '/'));
  const direct: CatalogBranch[] = [], inherited: CatalogBranch[] = [];
  let total = 0;
  const visit = (level: Map<string, CatalogBranch>) => {
    for (const node of level.values()) {
      if (matches([node.path])) {
        total++;
        const results = matches([node.name]) ? direct : inherited;
        if (results.length < limit) results.push(node);
      }
      if (node.children.size) visit(node.children);
    }
  };
  if (query.trim()) visit(tree);
  return { rows: direct.concat(inherited).slice(0, limit), total };
}
