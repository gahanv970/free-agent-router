import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandPath } from './config.js';
import { log } from './log.js';

function envNames(auth) {
  if (!auth) return [];
  const names = [];
  if (typeof auth.env === 'string' && auth.env.trim()) names.push(auth.env.trim());
  if (Array.isArray(auth.env)) {
    for (const name of auth.env) {
      if (typeof name === 'string' && name.trim()) names.push(name.trim());
    }
  }
  return names;
}

function readPath(value, dotPath) {
  if (!dotPath) return value;
  let current = value;
  for (const segment of String(dotPath).split('.')) {
    if (current === null || current === undefined) return undefined;
    current = current[segment];
  }
  return current;
}

function resolveSqliteDiscovery(source, baseDir) {
  const databasePath = expandPath(source.database, { baseDir, optional: true });
  if (!databasePath || !fs.existsSync(databasePath)) return null;
  let db;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const statement = db.prepare(source.query);
    const row = statement.get(...(Array.isArray(source.params) ? source.params : []));
    if (!row) return null;
    const firstValue = row[Object.keys(row)[0]];
    if (typeof firstValue !== 'string' || !firstValue) return null;
    let value = firstValue;
    if (source.valuePath) {
      let parsed;
      try {
        parsed = JSON.parse(firstValue);
      } catch {
        return null;
      }
      value = readPath(parsed, source.valuePath);
    }
    if (typeof value !== 'string' || !value.trim()) return null;
    return { token: value.trim(), source: `sqlite:${path.basename(databasePath)}` };
  } catch (error) {
    log.debug('Credential discovery failed', { source: 'sqlite', file: path.basename(databasePath), error: error.message });
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Resolve an API token from an environment variable or configured local read-only discovery source.
 * Never logs or returns anything that includes the token in an error.
 */
export function resolveBearerToken(auth, options = {}) {
  if (!auth) return { token: null, source: null, required: false };
  const baseDir = options.baseDir;
  for (const name of envNames(auth)) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim()) {
      return { token: value.trim(), source: `env:${name}`, required: auth.required !== false };
    }
  }
  const discoveries = Array.isArray(auth.discovery) ? auth.discovery : [];
  for (const source of discoveries) {
    if (!source || typeof source !== 'object') continue;
    if (source.type === 'sqlite') {
      const found = resolveSqliteDiscovery(source, baseDir);
      if (found) return { ...found, required: auth.required !== false };
    }
  }
  return { token: null, source: null, required: auth.required !== false };
}

export function missingAuthMessage(provider, auth) {
  const names = envNames(auth);
  const envHint = names.length ? ` Set ${names.join(' or ')} or configure local discovery.` : '';
  return `${provider.label} has no API key.${envHint}`;
}
