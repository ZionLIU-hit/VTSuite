import { plainControlName } from '../../vtsuite-library/src/catalog/split-settings.js';

// Labels describe the selected envelope. Never infer the route from the BIN or its name.
export const presetLabels = {
  closedLoop: '闭环文件注入（补 00 11 04）',
  bCommand: 'B 令裸码（补 00 11 01）',
  dustMotor: '防尘装置 b 电机（补 00 03 01）',
};

type Layout = {
  standardEnvelope?: unknown; wrapStandard?: unknown;
  controlPrefixHex?: unknown; controlSuffixHex?: unknown;
};

export function spacedHex(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\s:_-]/g, '').toUpperCase().match(/.{1,2}/g)?.join(' ') ?? '' : '';
}

export function prefixAction(route: Layout) {
  if (!route.wrapStandard) return '';
  if (route.standardEnvelope === 'zlq_eb90') return '补 00 11 04';
  if (route.standardEnvelope !== 'sunwise_control') return '';
  const prefix = spacedHex(route.controlPrefixHex), suffix = spacedHex(route.controlSuffixHex);
  return (prefix ? '补 ' + prefix : '不补前缀') + (suffix ? ' · 后缀 ' + suffix : '');
}

// Shorten the shipped names only for display. Keep saved names and IDs intact.
export function controlRouteLabel(name: string, route: Layout) {
  const action = prefixAction(route);
  if (!action) return name;
  if (route.standardEnvelope === 'zlq_eb90') return name + ' · ' + presetLabels.closedLoop;
  if (name === '闭环注入 · RT17 SA04' && action === '补 00 11 04') return presetLabels.closedLoop;
  if (name === 'B 令原码 · RT17 SA01' && action === '补 00 11 01') return presetLabels.bCommand;
  if (name === '防尘装置 b 电机 · RT03 SA01' && action === '补 00 03 01') return presetLabels.dustMotor;
  if (action === '不补前缀' && /^(前置站 VX|综1模拟器|系统管理单元|高通模拟器) · 指令自带参数$/.test(name))
    return name.split(' · ')[0] + ' · 不补前缀';
  return name + ' · ' + action;
}

// Translate shipped labels at display time without rewriting saved bindings.
export function profileLabel(name: string, route: Layout) {
  if (route.wrapStandard === false && (!name || name === '直发' || name === '无封装')) return '直发（无封装）';
  const action = prefixAction(route);
  if (name === '闭环注入（旧 ZLQ）' && route.standardEnvelope === 'zlq_eb90' && action)
    return '闭环注入（旧 ZLQ，' + action + '）';
  if (route.standardEnvelope === 'sunwise_control' && route.wrapStandard &&
      (!name || name === '指令自带地址（不补前缀）' || name === plainControlName)) {
    return action === '不补前缀' ? plainControlName : '主控封装（' + action + '）';
  }
  if (action === '不补前缀' && name.includes('不补前后缀')) return name;
  return action && !name.includes(action) ? name + '（' + action + '）' : name;
}
