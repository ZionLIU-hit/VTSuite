// Tokenize once per query. Each word must match one field of the same row.
export function createSearchMatcher(query: string) {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean);
  return (values: unknown[]) => {
    if (!terms.length) return true;
    const fields = values.map(value => String(value ?? '').toLocaleLowerCase());
    return terms.every(term => fields.some(field => field.includes(term)));
  };
}
