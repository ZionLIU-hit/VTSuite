import React from 'react';

// Keep the editable stem separate from the format, including when pasting a full filename.
function stem(value: string) {
  let name = value.trimEnd();
  if (!/\.json$/i.test(name)) return value;
  do {
    name = name.slice(0, -5).trimEnd();
  } while (/\.json$/i.test(name));
  return name;
}

export function protocolFilename(value: string) {
  const name = stem(value.trim()).trim();
  if (!name || name.length > 250 || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.endsWith('.') ||
      name.includes('..') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) return '';
  return name + '.json';
}

export const invalidProtocolName = '请输入有效的文件名，不含路径或特殊字符。';

export function ProtocolFilenameInput(props: React.InputHTMLAttributes<HTMLInputElement> & {value: string}) {
  return <span className="vtc-protocol-filename">
    <input {...props} value={stem(props.value)} spellCheck={false}/>
    <span aria-hidden="true">.json</span>
  </span>;
}
