import { createHttpAdapter } from './http-adapter.js';
import { createCliAdapter } from './cli-adapter.js';

export function createRegistry(config) {
  const providers = new Map();
  for (const [id, definition] of Object.entries(config.providers)) {
    const adapter = definition.type === 'http'
      ? createHttpAdapter(definition, { defaults: config.defaults, baseDir: config.baseDir })
      : createCliAdapter(definition, { defaults: config.defaults, baseDir: config.baseDir });
    providers.set(id, adapter);
  }

  return {
    config,
    providers,
    ids: [...providers.keys()],
    defaultOrder: config.fallbackOrder.filter((id) => providers.get(id)?.definition.enabled !== false),
    get(id) {
      return providers.get(id) || null;
    },
  };
}
