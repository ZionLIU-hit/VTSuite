import type { Context } from '@deepseek-ai/cordis';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { RuntimeManager, type RuntimeObservationOptions, type RuntimeOptions } from './manager.js';
export { RuntimeManager, RuntimeFailure } from './manager.js';
export { VtPolicy, type VtMode } from './vt-policy.js';
export const name = 'vtsuite-runtime-host';
export const inject = ['pluginPackages'];
export async function apply(ctx: Context, config: Pick<RuntimeOptions, 'tcEnabled' | 'tmEnabled' | 'tcCoreEnabled' | 'tmCoreEnabled' | 'testEnabled'> & { runtimeDiagnostics?: boolean } = {}) {
  const packages = ctx.get('pluginPackages') as { resolution?: { profileDir?: string }; packageOf(name: string, parentURL: string): { dir: string; manifest: { name: string } } | undefined };
  const profile = packages?.resolution?.profileDir;
  if (!profile || !path.isAbsolute(profile)) throw new Error('VTSuite Runtime requires an official DSH Profile identity.');
  const canonicalProfile = (await realpath(profile)).toLowerCase();
  const marker = path.join(profile, 'vtsuite-runtime-id.json');
  let identity: { profilePath: string; profileId: string };
  try { identity = JSON.parse(await readFile(marker, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; identity = { profilePath: canonicalProfile, profileId: randomUUID() }; try { await writeFile(marker, JSON.stringify(identity), { flag: 'wx' }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; identity = JSON.parse(await readFile(marker, 'utf8')); } }
  if (identity.profilePath !== canonicalProfile) { identity = { profilePath: canonicalProfile, profileId: randomUUID() }; await writeFile(marker, JSON.stringify(identity)); }
  if (!/^[a-f0-9-]{36}$/i.test(identity.profileId)) throw new Error('Invalid VTSuite Runtime Profile identity.');
  const profileKey = identity.profileId;
  const stateDirectory = path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'), 'VTSuite', 'runtime', 'profiles', profileKey);
  const bundle = packages.packageOf('@vtsuite/all', pathToFileURL(path.join(profile, 'package.json')).href);
  if (!bundle || bundle.manifest.name !== '@vtsuite/all' || !path.isAbsolute(bundle.dir)) throw new Error('VTSuite Runtime must be installed through the complete @vtsuite/all Bundle.');
  let observation: RuntimeObservationOptions | undefined;
  if (config.runtimeDiagnostics === true) {
    const catalog = ctx.get('vtsuiteLibrary')?.catalog;
    if (catalog) {
      const origins: Record<string, RuntimeObservationOptions['catalogSource']> = {
        '标准型号库': 'canonical', '默认新库': 'canonical', 'Desktop 配置': 'desktop',
        'Web 配置': 'web', '历史 Profile': 'legacy', '显式配置': 'configured',
      };
      observation = {
        host: profileKey, profileDirectory: canonicalProfile, catalogPath: catalog.filename,
        catalogSource: origins[catalog.selection.source] ?? 'configured',
        onSample: sample => console.debug('[VTSuite RPC]', sample),
      };
    }
  }
  const manager = new RuntimeManager({ observation, executable: path.join(bundle.dir, 'runtime', 'vtsuite-runtime.exe'), stateDirectory, profileId: profileKey,
    tcEnabled: config.tcEnabled, tmEnabled: config.tmEnabled, testEnabled: config.testEnabled,
    tcCoreEnabled: config.tcCoreEnabled, tmCoreEnabled: config.tmCoreEnabled });
  ctx.provide('vtsuiteRuntime', manager);
  ctx.effect(() => () => manager.dispose());
}
declare module '@deepseek-ai/cordis' { interface Context { vtsuiteRuntime: RuntimeManager } }
