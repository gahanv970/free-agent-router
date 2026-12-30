import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Expand ${VAR}, %VAR%, and a leading ~ in a configured path.
 * Returns null when optional=true and a referenced environment variable is missing.
 */
export function expandPath(value, options = {}) {
  if (typeof value !== 'string') return value;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const baseDir = options.baseDir ?? PROJECT_ROOT;
  let missing = false;

  let out = value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|%([A-Za-z_][A-Za-z0-9_]*)%/g,
    (match, braced, percent) => {
      const name = braced || percent;
      const replacement = env[name];
      if (replacement === undefined || replacement === '') {
        missing = true;
        return match;
      }
      return replacement;
    },
  );

  if (missing && options.optional) return null;

  if (out === '~' || out.startsWith('~/') || out.startsWith('~\\')) {
    out = path.join(home, out.slice(1).replace(/^[\\/]/, ''));
  }
  if (!path.isAbsolute(out)) out = path.resolve(baseDir, out);
  return path.normalize(out);
}

export function resolveConfigPath(env = process.env) {
  const configured = env.FREE_AGENT_ROUTER_CONFIG;
  if (configured && configured.trim()) {
    return path.resolve(expandPath(configured.trim(), { env }));
  }
  return path.join(PROJECT_ROOT, 'providers.json');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertString(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ConfigError(`${label} must be a non-empty string.`);
  }
}

export function loadConfig(configPath = resolveConfigPath()) {
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    throw new ConfigError(`Could not read providers config at ${configPath}: ${error.message}`);
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`providers config at ${configPath} is not valid JSON: ${error.message}`);
  }

  if (!isPlainObject(raw)) throw new ConfigError('providers config must be a JSON object.');
  if (!isPlainObject(raw.providers) || Object.keys(raw.providers).length === 0) {
    throw new ConfigError('providers config must contain a non-empty "providers" object.');
  }

  const baseDir = path.dirname(configPath);
  const defaults = isPlainObject(raw.defaults) ? raw.defaults : {};
  const fallbackOn = Array.isArray(defaults.fallbackOn)
    ? defaults.fallbackOn.filter((item) => typeof item === 'string')
    : ['timeout', 'rate_limited', 'unavailable', 'not_installed', 'auth', 'invalid_output'];

  const providers = {};
  for (const [id, definition] of Object.entries(raw.providers)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
      throw new ConfigError(`Provider id "${id}" is invalid. Use letters, digits, dot, dash, or underscore.`);
    }
    if (!isPlainObject(definition)) {
      throw new ConfigError(`Provider "${id}" must be an object.`);
    }
    const type = definition.type;
    if (type !== 'http' && type !== 'cli') {
      throw new ConfigError(`Provider "${id}" has unsupported type "${type}". Use "http" or "cli".`);
    }
    if (type === 'http') {
      assertString(definition.baseUrl, `providers.${id}.baseUrl`);
    } else {
      const hasCommand = typeof definition.command === 'string' && definition.command.trim();
      const hasFallbacks = Array.isArray(definition.commandFallbacks) && definition.commandFallbacks.length > 0;
      if (!hasCommand && !hasFallbacks) {
        throw new ConfigError(`providers.${id} must define "command" or "commandFallbacks".`);
      }
      if (definition.pty) {
        assertString(definition.pty.driver, `providers.${id}.pty.driver`);
      }
    }
    providers[id] = {
      ...definition,
      id,
      label: typeof definition.label === 'string' && definition.label.trim() ? definition.label.trim() : id,
      enabled: definition.enabled !== false,
    };
  }

  const enabledIds = Object.keys(providers).filter((id) => providers[id].enabled);
  let fallbackOrder;
  if (raw.fallbackOrder === undefined) {
    fallbackOrder = enabledIds;
  } else {
    if (!Array.isArray(raw.fallbackOrder)) {
      throw new ConfigError('"fallbackOrder" must be an array of provider ids.');
    }
    const seen = new Set();
    fallbackOrder = [];
    for (const id of raw.fallbackOrder) {
      if (typeof id !== 'string' || !providers[id]) {
        throw new ConfigError(`"fallbackOrder" references unknown provider "${id}".`);
      }
      if (!seen.has(id)) {
        seen.add(id);
        fallbackOrder.push(id);
      }
    }
  }

  return {
    configPath,
    baseDir,
    defaults,
    fallbackOn: new Set(fallbackOn),
    fallbackOrder,
    providers,
  };
}
