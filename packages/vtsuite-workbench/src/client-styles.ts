import type { Context } from '@deepseek-ai/cordis';
import eventStyles from '../../vtsuite-events/src/styles.css';
import eventTable from '../../vtsuite-events/src/event-table.css';
import buttons from '../../vtsuite-library-ui/src/vtm-buttons.css';
import monitoringStyles from '../../vtsuite-monitoring/src/styles.css';
import hexBytes from '../../vtsuite-telecommand-ui/src/hex-bytes.css';
import injection from '../../vtsuite-telecommand-ui/src/parameter-injection.css';
import picker from '../../vtsuite-telecommand-ui/src/picker-catalog.css';
import header from '../../vtsuite-telecommand-ui/src/zlq-header.css';
import callout from '../../vtsuite-telemetry-ui/src/plot-callout.css';
import basket from '../../vtsuite-telemetry-ui/src/selection-basket.css';

// A detached editor uses shared controls even without their source panels.
// Own these rules for the shell lifetime, independently of panel navigation.
export function mountSharedStyles(ctx: Context, active: Set<string>, disabled: Set<string>) {
  const testing = active.has('vtsuite-testing-ui');
  const commands = testing || active.has('vtsuite-telecommand-ui');
  const monitoring = active.has('vtsuite-monitoring');
  const events = !disabled.has('vtsuite-events');
  const rules = [
    events && eventStyles, events && eventTable,
    (commands || events) && hexBytes, commands && header, commands && injection, commands && picker,
    testing && !monitoring && !disabled.has('vtsuite-monitoring') && monitoringStyles,
  ].filter(Boolean);
  appendStyles(ctx, '@vtsuite/shared', rules);
}

// These shared controls previously followed each panel's generic button rules.
// Keep that cascade in both main and detached views, with just one copy.
export function mountControlStyles(ctx: Context, active: Set<string>) {
  const plots = active.has('vtsuite-telemetry-ui') || active.has('vtsuite-history');
  appendStyles(ctx, '@vtsuite/controls', [
    plots && callout, plots && buttons, (plots || active.has('vtsuite-monitoring')) && basket,
  ].filter(Boolean));
}

function appendStyles(ctx: Context, name: string, rules: (string | false)[]) {
  if (!rules.length) return;
  ctx.effect(() => {
    const style = document.createElement('style');
    style.dataset.pluginCss = name;
    style.textContent = rules.join('\n');
    document.head.append(style);
    return () => style.remove();
  });
}
