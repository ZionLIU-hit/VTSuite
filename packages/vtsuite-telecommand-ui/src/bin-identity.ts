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

// Only shorten delimited hex tokens in BIN filenames. Full names remain
// available to search, review and send verification.
export function displayBinName(name: string) {
  if (!/\.bin$/i.test(name)) return name;
  return name.replace(/(^|[_\s-])([0-9a-f]{16,64})(?=[_\s.-])/gi,
    (_, separator, hash) => separator + hash.slice(0, 8) + '…');
}
export const unsupportedNode = '主控源包 · 专用封装未支持';
