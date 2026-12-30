import { AgentError, formatDuration, toAgentError } from './errors.js';
import { log } from './log.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function successResult(text, structuredContent) {
  const result = { content: [{ type: 'text', text }] };
  if (structuredContent !== undefined) result.structuredContent = structuredContent;
  return result;
}

function errorResult(message, structuredContent) {
  const result = { isError: true, content: [{ type: 'text', text: message }] };
  if (structuredContent !== undefined) result.structuredContent = structuredContent;
  return result;
}

function yesNo(value) {
  if (value === null || value === undefined) return 'n/a';
  return value ? 'yes' : 'no';
}

function describeHealth(health) {
  const status = String(health.status || (health.ok ? 'ready' : 'error')).toUpperCase();
  const lines = [`- ${health.id} [${health.type}] - ${status} (${health.label})`];
  const reach = [`reachable=${yesNo(health.reachable)}`];
  if (health.type === 'cli') reach.unshift(`installed=${yesNo(health.installed)}`);
  lines.push(`    ${reach.join(', ')}`);

  const details = [];
  if (health.default_model) details.push(`default_model=${health.default_model}`);
  if (health.type === 'http') {
    if (health.models) {
      const modelBits = [`total=${health.models.total}`];
      if (health.models.free > 0) modelBits.push(`free=${health.models.free}`);
      if (health.models.available !== null && health.models.available !== undefined) {
        modelBits.push(`available=${health.models.available}`);
      }
      details.push(`models=${modelBits.join('/')}`);
    }
    if (health.auth_source) details.push(`auth=${health.auth_source}`);
  } else {
    if (health.version) details.push(`version=${health.version}`);
    details.push(`signed_in=${yesNo(health.authenticated)}`);
    if (health.driver) details.push(`driver=${health.driver.ready ? 'ready' : 'missing'}`);
  }
  if (details.length) lines.push(`    ${details.join(', ')}`);
  if (health.error) lines.push(`    error: ${health.error}`);
  return lines.join('\n');
}

function validatePrompt(args) {
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
    return 'prompt must be a non-empty string.';
  }
  return null;
}

function validateProviderArg(registry, provider) {
  if (typeof provider !== 'string' || !provider.trim()) {
    return { error: `provider is required. Configured backends: ${registry.ids.join(', ')}.` };
  }
  const adapter = registry.get(provider.trim());
  if (!adapter) {
    return { error: `Unknown backend "${provider.trim()}". Configured backends: ${registry.ids.join(', ')}.` };
  }
  return { adapter };
}

function validateModelArg(model) {
  if (model === undefined || model === null) return { model: undefined };
  if (typeof model !== 'string') return { error: 'model must be a string when provided.' };
  return { model: model.trim() || undefined };
}

export function createTools(registry) {
  const providerIds = registry.ids;

  const definitions = [
    {
      name: 'list_backends',
      title: 'List configured backends',
      description: 'List every backend configured in providers.json and report whether it is installed, reachable, authenticated, and ready.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'ask_backend',
      title: 'Ask one backend',
      description: 'Send a prompt to a specific configured backend. model is optional and defaults to that backend\'s configured default model; the Freebuff CLI uses its active CLI model.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Prompt to send to the backend.' },
          provider: {
            type: 'string',
            enum: providerIds,
            description: 'Configured backend id.',
          },
          model: {
            type: ['string', 'null'],
            description: 'Optional model id override. Omit or pass null to use the backend default.',
          },
        },
        required: ['prompt', 'provider'],
        additionalProperties: false,
      },
    },
    {
      name: 'ask_with_fallback',
      title: 'Ask with fallback',
      description: 'Send a prompt to backends in order, falling back when a backend times out, is rate-limited, or is otherwise unavailable. Returns which backend answered plus the attempt trail.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Prompt to send to the backends.' },
          order: {
            type: 'array',
            items: { type: 'string', enum: providerIds },
            description: 'Optional ordered list of backend ids. Defaults to fallbackOrder from providers.json.',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
  ];

  async function handleListBackends() {
    const healthResults = await Promise.all(
      registry.ids.map(async (id) => {
        const adapter = registry.get(id);
        try {
          return await adapter.healthCheck();
        } catch (error) {
          const agentError = toAgentError(error, `${adapter.label} health check failed.`);
          log.warn('Health check failed', { provider: id, error_type: agentError.type, message: agentError.message });
          return {
            id,
            label: adapter.label,
            type: adapter.type,
            enabled: adapter.definition.enabled,
            ok: false,
            status: 'error',
            installed: null,
            reachable: false,
            authenticated: null,
            default_model: adapter.defaultModel,
            error: agentError.message,
          };
        }
      }),
    );

    const ready = healthResults.filter((item) => item.ok).length;
    const header = `Configured backends: ${healthResults.length} (${ready} ready)`;
    const text = `${header}\n${healthResults.map(describeHealth).join('\n')}`;
    const structured = {
      backends: healthResults.map((item) => ({ ...item, ready: Boolean(item.ok) })),
    };
    return successResult(text, structured);
  }

  async function handleAskBackend(rawArgs) {
    const args = isPlainObject(rawArgs) ? rawArgs : {};
    const promptError = validatePrompt(args);
    if (promptError) return errorResult(promptError);
    const providerCheck = validateProviderArg(registry, args.provider);
    if (providerCheck.error) return errorResult(providerCheck.error);
    const modelCheck = validateModelArg(args.model);
    if (modelCheck.error) return errorResult(modelCheck.error);

    const adapter = providerCheck.adapter;
    try {
      const result = await adapter.ask({ prompt: args.prompt, model: modelCheck.model });
      const text = [
        `provider: ${result.provider}`,
        `model: ${result.model ?? 'default'}`,
        `elapsed: ${formatDuration(result.elapsedMs)}`,
        '',
        result.text,
      ].join('\n');
      return successResult(text, {
        ok: true,
        provider: result.provider,
        label: result.label,
        model: result.model,
        text: result.text,
        elapsed_ms: result.elapsedMs,
        usage: result.usage ?? null,
      });
    } catch (error) {
      const agentError = toAgentError(error, `${adapter.label} failed.`);
      log.warn('ask_backend failed', {
        provider: adapter.id,
        error_type: agentError.type,
        message: agentError.message,
      });
      return errorResult(agentError.message, {
        ok: false,
        provider: adapter.id,
        error_type: agentError.type,
        message: agentError.message,
      });
    }
  }

  async function handleAskWithFallback(rawArgs) {
    const args = isPlainObject(rawArgs) ? rawArgs : {};
    const promptError = validatePrompt(args);
    if (promptError) return errorResult(promptError);

    let order;
    if (args.order === undefined || args.order === null) {
      order = registry.defaultOrder.slice();
    } else {
      if (!Array.isArray(args.order)) return errorResult('order must be an array of backend ids.');
      if (args.order.length === 0) return errorResult('order must contain at least one backend id.');
      const seen = new Set();
      order = [];
      for (const entry of args.order) {
        if (typeof entry !== 'string' || !entry.trim()) {
          return errorResult('order entries must be non-empty backend id strings.');
        }
        const id = entry.trim();
        if (!registry.get(id)) {
          return errorResult(`order contains unknown backend "${id}". Configured backends: ${registry.ids.join(', ')}.`);
        }
        if (!seen.has(id)) {
          seen.add(id);
          order.push(id);
        }
      }
    }

    if (order.length === 0) {
      return errorResult('No enabled backends are configured for fallback.');
    }

    const started = Date.now();
    const attempts = [];
    const fallbackOn = registry.config.fallbackOn;

    for (const id of order) {
      const adapter = registry.get(id);
      if (!adapter.definition.enabled) {
        attempts.push({
          provider: id,
          status: 'error',
          error_type: 'unavailable',
          message: `${adapter.label} is disabled in providers.json.`,
          elapsed_ms: 0,
        });
        continue;
      }
      const attemptStart = Date.now();
      try {
        const result = await adapter.ask({ prompt: args.prompt });
        attempts.push({
          provider: id,
          status: 'ok',
          model: result.model,
          elapsed_ms: result.elapsedMs,
        });
        const trail = attempts
          .map((attempt) => `${attempt.provider} [${attempt.status === 'ok' ? 'ok' : attempt.error_type}]`)
          .join(' -> ');
        const totalElapsed = Date.now() - started;
        const text = [
          `answered_by: ${result.provider}`,
          `model: ${result.model ?? 'default'}`,
          `attempts: ${trail}`,
          `elapsed: ${formatDuration(totalElapsed)}`,
          '',
          result.text,
        ].join('\n');
        return successResult(text, {
          ok: true,
          provider: result.provider,
          label: result.label,
          model: result.model,
          text: result.text,
          elapsed_ms: totalElapsed,
          attempts,
          usage: result.usage ?? null,
        });
      } catch (error) {
        const agentError = toAgentError(error, `${adapter.label} failed.`);
        const attemptElapsed = Date.now() - attemptStart;
        attempts.push({
          provider: id,
          status: 'error',
          error_type: agentError.type,
          message: agentError.message,
          elapsed_ms: attemptElapsed,
        });
        log.warn('Fallback attempt failed', {
          provider: id,
          error_type: agentError.type,
          message: agentError.message,
          elapsed_ms: attemptElapsed,
        });

        if (!fallbackOn.has(agentError.type)) {
          const trailLines = attempts
            .map((attempt) => `- ${attempt.provider}: ${attempt.error_type} - ${attempt.message}`)
            .join('\n');
          return errorResult(
            `${adapter.label} failed with "${agentError.type}", which is not configured for fallback.\n${trailLines}`,
            { ok: false, error_type: agentError.type, attempts },
          );
        }
      }
    }

    const trailLines = attempts
      .map((attempt) => `- ${attempt.provider}: ${attempt.error_type} - ${attempt.message}`)
      .join('\n');
    return errorResult(
      `All ${attempts.length} backend attempt(s) failed.\n${trailLines}`,
      { ok: false, error_type: 'all_failed', attempts },
    );
  }

  const handlers = {
    list_backends: handleListBackends,
    ask_backend: handleAskBackend,
    ask_with_fallback: handleAskWithFallback,
  };

  async function callTool(name, args) {
    const handler = handlers[name];
    if (!handler) {
      throw new AgentError('bad_request', `Unknown tool "${name}".`);
    }
    return handler(args);
  }

  return { definitions, callTool, handlers };
}
