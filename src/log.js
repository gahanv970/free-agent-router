const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function configuredLevel() {
  const raw = (process.env.FREE_AGENT_ROUTER_LOG_LEVEL || 'info').toLowerCase();
  return LEVELS[raw] ?? LEVELS.info;
}

function serializeMeta(meta) {
  if (meta === undefined || meta === null) return '';
  if (meta instanceof Error) {
    return ` ${JSON.stringify({ error: meta.name, message: meta.message })}`;
  }
  try {
    return ` ${JSON.stringify(meta, (_key, value) => {
      if (typeof value === 'string' && value.length > 600) return `${value.slice(0, 600)}…`;
      return value;
    })}`;
  } catch {
    return '';
  }
}

/**
 * All diagnostics go to stderr. stdout is reserved exclusively for MCP JSON-RPC frames.
 */
function write(level, message, meta) {
  if (LEVELS[level] < configuredLevel()) return;
  const line = `[free-agent-router] ${level.toUpperCase()} ${message}${serializeMeta(meta)}\n`;
  try {
    process.stderr.write(line);
  } catch {
    // Never let logging break the server or touch stdout.
  }
}

export const log = {
  debug: (message, meta) => write('debug', message, meta),
  info: (message, meta) => write('info', message, meta),
  warn: (message, meta) => write('warn', message, meta),
  error: (message, meta) => write('error', message, meta),
};
