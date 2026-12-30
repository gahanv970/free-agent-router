import { AgentError, firstLine, formatDuration } from './errors.js';
import { missingAuthMessage, resolveBearerToken } from './auth.js';
import { log } from './log.js';

function joinUrl(baseUrl, relativePath) {
  if (/^https?:\/\//i.test(relativePath)) return relativePath;
  return `${baseUrl.replace(/\/+$/, '')}/${relativePath.replace(/^\/+/, '')}`;
}

function expandHeaderValue(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => process.env[name] ?? '');
}

function buildHeaders(definition, token) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (definition.headers && typeof definition.headers === 'object') {
    for (const [name, value] of Object.entries(definition.headers)) {
      if (typeof value === 'string') headers[name] = expandHeaderValue(value);
    }
  }
  if (token) {
    const auth = definition.auth || {};
    const headerName = typeof auth.headerName === 'string' && auth.headerName.trim()
      ? auth.headerName.trim()
      : 'Authorization';
    const prefix = auth.prefix !== undefined ? String(auth.prefix) : 'Bearer ';
    headers[headerName] = `${prefix}${token}`;
  }
  return headers;
}

function parseRetryAfter(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

function errorDetailFromBody(body, rawText) {
  if (body && typeof body === 'object') {
    const candidate = body.error ?? body.message ?? body.detail;
    if (typeof candidate === 'string') return firstLine(candidate, 160);
    if (candidate && typeof candidate === 'object') {
      if (typeof candidate.message === 'string') return firstLine(candidate.message, 160);
      if (typeof candidate.code === 'string') return firstLine(candidate.code, 160);
    }
  }
  return firstLine(rawText || '', 160);
}

function parseBody(rawText) {
  if (!rawText) return null;
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

function mapHttpError(status, label, body, rawText, retryAfterMs) {
  const detail = errorDetailFromBody(body, rawText);
  if (status === 429) {
    return new AgentError(
      'rate_limited',
      `${label} rate-limited the request (HTTP 429). Try again shortly or use ask_with_fallback.`,
      { status, retryAfterMs },
    );
  }
  if (status === 401 || status === 403) {
    return new AgentError(
      'auth',
      `${label} rejected the API key (HTTP ${status}). Check the configured credentials.`,
      { status },
    );
  }
  if (status === 408 || status === 504) {
    return new AgentError('timeout', `${label} timed out upstream (HTTP ${status}).`, { status });
  }
  if (status === 400 || status === 404 || status === 409 || status === 410 || status === 422) {
    const suffix = detail ? `: ${detail}` : '.';
    return new AgentError(
      'bad_request',
      `${label} rejected the request (HTTP ${status})${suffix}`,
      { status },
    );
  }
  if (status >= 500) {
    return new AgentError(
      'unavailable',
      `${label} returned HTTP ${status} (upstream unavailable).`,
      { status },
    );
  }
  return new AgentError('unavailable', `${label} returned HTTP ${status}.`, { status });
}

function networkError(error, label, baseUrl, timeoutMs) {
  const name = error?.name || '';
  const code = error?.code || error?.cause?.code || '';
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
    return new AgentError('timeout', `${label} timed out after ${formatDuration(timeoutMs)}.`, { cause: error });
  }
  let origin = baseUrl;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    // keep baseUrl
  }
  return new AgentError(
    'unavailable',
    `${label} is unreachable at ${origin} (connection failed).`,
    { cause: error },
  );
}

function extractMessageText(body) {
  const choice = Array.isArray(body?.choices) ? body.choices[0] : null;
  const message = choice?.message ?? choice?.delta ?? {};
  const content = message?.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        if (part && typeof part.content === 'string') return part.content;
        return '';
      })
      .join('');
  } else if (typeof choice?.text === 'string') {
    text = choice.text;
  }
  if (!text.trim()) {
    const reasoning = message?.reasoning ?? message?.reasoning_content;
    if (typeof reasoning === 'string') text = reasoning;
  }
  return text.trim();
}

export function createHttpAdapter(definition, { defaults, baseDir }) {
  const id = definition.id;
  const label = definition.label;
  const defaultTimeoutMs = Number(definition.timeoutMs ?? defaults.timeoutMs ?? 60000);
  const healthTimeoutMs = Number(definition.healthTimeoutMs ?? defaults.healthTimeoutMs ?? 8000);
  const auth = definition.auth || null;
  const chatPath = definition.chatPath || 'chat/completions';
  const modelsPath = definition.modelsPath || 'models';
  const hasModelsEndpoint = definition.modelsPath !== false;

  function resolveAuth() {
    return resolveBearerToken(auth, { baseDir });
  }

  function requireToken() {
    if (!auth) return { token: null, source: null };
    const resolved = resolveBearerToken(auth, { baseDir });
    if (!resolved.token && resolved.required) {
      throw new AgentError('auth', missingAuthMessage(definition, auth));
    }
    return resolved;
  }

  async function ask({ prompt, model }) {
    if (!definition.enabled) {
      throw new AgentError('unavailable', `${label} is disabled in providers.json.`);
    }
    const started = Date.now();
    const requestedModel = typeof model === 'string' && model.trim()
      ? model.trim()
      : definition.defaultModel;
    if (typeof requestedModel !== 'string' || !requestedModel.trim()) {
      throw new AgentError('bad_request', `${label} has no model configured and no model was provided.`);
    }

    const { token } = requireToken();
    const timeoutMs = defaultTimeoutMs;
    const url = joinUrl(definition.baseUrl, chatPath);

    const body = {
      ...(definition.extraBody && typeof definition.extraBody === 'object' ? definition.extraBody : {}),
      model: requestedModel,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    };
    if (definition.maxTokens !== undefined) body.max_tokens = definition.maxTokens;
    else if (defaults.maxTokens !== undefined) body.max_tokens = defaults.maxTokens;
    else body.max_tokens = 1024;
    if (definition.temperature !== undefined) body.temperature = definition.temperature;
    else if (defaults.temperature !== undefined) body.temperature = defaults.temperature;
    else body.temperature = 0.2;

    log.debug('HTTP request', { provider: id, url, model: requestedModel, timeout_ms: timeoutMs });
    let response;
    let rawText;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: buildHeaders(definition, token),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      rawText = await response.text();
    } catch (error) {
      const wrapped = networkError(error, label, definition.baseUrl, timeoutMs);
      log.warn('HTTP request failed', { provider: id, error_type: wrapped.type, elapsed_ms: Date.now() - started });
      throw wrapped;
    }

    const parsed = parseBody(rawText);
    if (!response.ok) {
      const httpError = mapHttpError(
        response.status,
        label,
        parsed,
        rawText,
        parseRetryAfter(response.headers),
      );
      log.warn('HTTP request returned an error', {
        provider: id,
        status: response.status,
        error_type: httpError.type,
        elapsed_ms: Date.now() - started,
      });
      throw httpError;
    }

    if (parsed && typeof parsed === 'object' && parsed.error) {
      const embedded = mapHttpError(
        Number(parsed.error.code) || 502,
        label,
        parsed,
        rawText,
        undefined,
      );
      log.warn('HTTP response embedded an error', { provider: id, error_type: embedded.type });
      throw embedded;
    }

    const text = extractMessageText(parsed);
    if (!text) {
      throw new AgentError('invalid_output', `${label} returned an empty response.`);
    }

    const elapsedMs = Date.now() - started;
    log.debug('HTTP request succeeded', {
      provider: id,
      model: parsed?.model || requestedModel,
      elapsed_ms: elapsedMs,
    });

    return {
      provider: id,
      label,
      type: 'http',
      model: parsed?.model || requestedModel,
      text,
      elapsedMs,
      usage: parsed?.usage ?? null,
      finishReason: parsed?.choices?.[0]?.finish_reason ?? null,
    };
  }

  async function healthCheck() {
    const started = Date.now();
    if (!definition.enabled) {
      return {
        id,
        label,
        type: 'http',
        enabled: false,
        default_model: definition.defaultModel || null,
        base_url: definition.baseUrl,
        installed: null,
        reachable: false,
        authenticated: null,
        ok: false,
        status: 'disabled',
        error: `${label} is disabled in providers.json.`,
      };
    }
    const resolved = resolveAuth();
    const tokenMissing = Boolean(auth && auth.required !== false && !resolved.token);
    const base = {
      id,
      label,
      type: 'http',
      enabled: definition.enabled,
      default_model: definition.defaultModel || null,
      base_url: definition.baseUrl,
      installed: null,
      reachable: false,
      authenticated: Boolean(resolved.token),
      auth_source: resolved.source,
    };

    if (!hasModelsEndpoint) {
      return {
        ...base,
        ok: !tokenMissing,
        status: tokenMissing ? 'needs_auth' : 'ready',
        error: tokenMissing ? missingAuthMessage(definition, auth) : undefined,
      };
    }

    const url = joinUrl(definition.baseUrl, modelsPath);
    const timeoutMs = healthTimeoutMs;
    let response;
    let rawText;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: buildHeaders(definition, resolved.token),
        signal: AbortSignal.timeout(timeoutMs),
      });
      rawText = await response.text();
    } catch (error) {
      const wrapped = networkError(error, label, definition.baseUrl, timeoutMs);
      return {
        ...base,
        ok: false,
        status: tokenMissing ? 'needs_auth' : wrapped.type === 'timeout' ? 'timeout' : 'unreachable',
        error: wrapped.message,
        elapsed_ms: Date.now() - started,
      };
    }

    const parsed = parseBody(rawText);
    if (!response.ok) {
      let mapped = mapHttpError(response.status, label, parsed, rawText, parseRetryAfter(response.headers));
      if (tokenMissing && (response.status === 401 || response.status === 403)) {
        mapped = new AgentError('auth', missingAuthMessage(definition, auth));
      }
      return {
        ...base,
        reachable: true,
        ok: false,
        status: mapped.type === 'rate_limited' ? 'rate_limited' : tokenMissing ? 'needs_auth' : mapped.type === 'auth' ? 'auth_failed' : 'error',
        error: mapped.message,
        elapsed_ms: Date.now() - started,
      };
    }

    if (tokenMissing) {
      return {
        ...base,
        reachable: true,
        ok: false,
        status: 'needs_auth',
        error: missingAuthMessage(definition, auth),
        elapsed_ms: Date.now() - started,
      };
    }

    const models = Array.isArray(parsed?.data) ? parsed.data : [];
    const freeCount = models.filter((item) => {
      const pricing = item?.pricing;
      if (!pricing || typeof pricing !== 'object') return false;
      const promptPrice = Number(pricing.prompt);
      const completionPrice = Number(pricing.completion);
      return Number.isFinite(promptPrice) && Number.isFinite(completionPrice)
        && promptPrice === 0 && completionPrice === 0;
    }).length;
    const hasAvailableFlag = models.some((item) => typeof item?.available === 'boolean');
    const availableCount = hasAvailableFlag
      ? models.filter((item) => item?.available === true).length
      : null;

    const summary = {
      total: models.length,
      available: availableCount,
      free: freeCount,
    };

    return {
      ...base,
      reachable: true,
      ok: true,
      status: 'ready',
      models: summary,
      elapsed_ms: Date.now() - started,
    };
  }

  return {
    id,
    label,
    type: 'http',
    definition,
    defaultModel: definition.defaultModel || null,
    supportsModelSelection: true,
    ask,
    healthCheck,
  };
}
