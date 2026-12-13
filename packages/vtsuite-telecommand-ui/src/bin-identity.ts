/** Filename is only a suggestion. Never use it to infer payload semantics. */
export function suggestBinIdentity(filename: string) {
  const stem = filename.replace(/\.bin$/i, '');
  const matches = [...stem.matchAll(/(?<![A-Za-z0-9])(YKE|YKM)\d+(?![A-Za-z0-9])/gi)];
  if (matches.length !== 1) return undefined;
  const [match] = matches;
  return {
    commandCode: match[0].toUpperCase(),
    commandName: stem.slice(match.index! + match[0].length).replace(/^[\s_—–－-]+/, '') || stem,
    category: match[1].toUpperCase(),
  };
}
