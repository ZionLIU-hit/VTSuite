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

/** Preserve the original command and BIN metadata; the alias is never sent to the runtime. */
export function displayCommandCode(code: string, control: unknown, compact = true): string {
  if (!control || !code.startsWith('SW_')) return code;
  const menu = /^SW_XLSX_MENU_(\d+)$/.exec(code);
  if (menu) return menu[1];
  return 'ZLQ_' + (compact && code.length > 17 ? code.slice(-8) : code.slice(3));
}

/** Short labels are for display only. Resource selection always uses resourceId. */
export function binCodeSource(meta: Record<string, string>) {
  const source = meta.sourceCommandId;
  if (meta.sourceProtocolResourceId && source) return '来源协议 · ' + source;
  if (meta.vtcNode && source) {
    const menu = /^SW_XLSX_MENU_(\d+)$/.exec(source);
    if (menu) {
      const serial = meta.bNumber || menu[1];
      if (serial !== meta.commandCode) return 'B 令编号 · ' + meta.commandCode + '（序号 ' + serial + '）';
      return (meta.bNumber ? 'B 令表编号' : 'B 令索引编号') + ' · ' + meta.commandCode + '（' + source + '）';
    }
    return 'VTC 资源 ID · ' + source + (meta.commandCode && meta.commandCode !== source ? '（列表显示缩写）' : '');
  }
  return meta.commandCode ? '指令属性中的编号 · ' + meta.commandCode : source ? '源指令 ID · ' + source : '未设置指令编号';
}
