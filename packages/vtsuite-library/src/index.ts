import type { Context } from '@deepseek-ai/cordis';
import path from 'node:path';
import { createServices, createTools, type LibraryOptions } from './tools/index.js';
import { integer, fail } from './types.js';
export { createServices, createTools } from './tools/index.js';
export { CatalogService } from './catalog/catalog.js';
export { ResourceSearchService, ResourceResolver, resourceId } from './search/resources.js';
export { ResourceReaderService, decodeText, extractDocument } from './readers/reader.js';
export { NativeFileService } from './native/native.js';
export * from './types.js';
export const name = 'vtsuite-library';
export const inject = ['tools'];
export function apply(ctx: Context, config: LibraryOptions = {}) {
  if (config.catalogPath !== undefined && (!path.isAbsolute(config.catalogPath) || config.catalogPath.includes('\0'))) fail('INVALID_ARGUMENT', 'catalogPath 必须是绝对路径。');
  const options: LibraryOptions = {
    catalogPath: config.catalogPath,
    maxEntries: integer(config.maxEntries, 10000, 1, 100000, 'maxEntries'),
    maxDepth: integer(config.maxDepth, 12, 0, 32, 'maxDepth'),
    timeoutMs: integer(config.timeoutMs, 5000, 1, 30000, 'timeoutMs'),
  };
  // Cordis binds tools.register effects to this plugin's lifecycle scope.
  const services = createServices(options);
  ctx.provide('vtsuiteLibrary', services);
  for (const tool of createTools(services)) ctx.tools.register(tool);
}
