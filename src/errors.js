export class AgentError extends Error {
  /**
   * @param {string} type short machine-readable error class
   * @param {string} message short, user-readable message (never include secrets)
   * @param {{ status?: number, retryAfterMs?: number, cause?: unknown }} [meta]
   */
  constructor(type, message, meta = {}) {
    super(message, meta.cause !== undefined ? { cause: meta.cause } : undefined);
    this.name = 'AgentError';
    this.type = type;
    if (meta.status !== undefined) this.status = meta.status;
    if (meta.retryAfterMs !== undefined) this.retryAfterMs = meta.retryAfterMs;
  }
}

export function toAgentError(error, fallbackMessage = 'The backend failed.') {
  if (error instanceof AgentError) return error;
  const message = error && typeof error.message === 'string' && error.message.trim()
    ? error.message.trim().slice(0, 240)
    : fallbackMessage;
  return new AgentError('unavailable', message, { cause: error });
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  return `${Math.round(seconds)}s`;
}

export function firstLine(text, maxLength = 180) {
  if (typeof text !== 'string') return '';
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}
