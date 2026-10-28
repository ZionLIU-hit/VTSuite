import type { Context } from '@deepseek-ai/cordis';
import path from 'node:path';
import { homedir } from 'node:os';
import { RuntimeManager, bundledRuntimePath } from './manager.js';
export { RuntimeManager, RuntimeFailure } from './manager.js';
export const name = 'vtsuite-runtime-host';
export const inject = ['pluginPackages'];
export function apply(ctx: Context, config: { tcEnabled?: boolean; allowReal?: boolean } = {}) {
  const packages = ctx.get('pluginPackages') as { resolution?: { profileDir?: string } };
  const profile = packages?.resolution?.profileDir;
  if (!profile || !path.isAbsolute(profile)) throw new Error('VTSuite Runtime requires an official DSH Profile identity.');
  const profileKey = encodeURIComponent(path.resolve(profile).toLowerCase());
  const stateDirectory = path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'), 'VTSuite', 'runtime', 'profiles', profileKey);
  const manager = new RuntimeManager({ executable: bundledRuntimePath(), stateDirectory, tcEnabled: config.tcEnabled, allowReal: config.allowReal });
  ctx.provide('vtsuiteRuntime', manager);
  ctx.effect(() => () => manager.stop());
}
declare module '@deepseek-ai/cordis' { interface Context { vtsuiteRuntime: RuntimeManager } }
