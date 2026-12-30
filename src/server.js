#!/usr/bin/env node
import readline from 'node:readline';
import { loadConfig, resolveConfigPath } from './config.js';
import { createRegistry } from './registry.js';
import { createTools } from './tools.js';
import { log } from './log.js';
import { AgentError } from './errors.js';

const SERVER_NAME = 'free-agent-router';
const SERVER_VERSION = '1.0.0';
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

function send(message) {
  // stdout is reserved exclusively for newline-delimited JSON-RPC frames.
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: '2.0', id: id ?? null, error });
}

let config;
let registry;
let tools;
try {
  const configPath = resolveConfigPath();
  config = loadConfig(configPath);
  registry = createRegistry(config);
  tools = createTools(registry);
  log.info('Registry loaded', {
    config: config.configPath,
    backends: registry.ids,
    fallback_order: registry.defaultOrder,
  });
} catch (error) {
  log.error('Failed to start', { message: error?.message || String(error) });
  process.exit(1);
}

async function handleRequest(message) {
  const { id, method, params } = message;
  const isNotification = !Object.prototype.hasOwnProperty.call(message, 'id');
  log.debug('RPC request', { method, id: id ?? null, notification: isNotification });

  if (typeof method !== 'string' || !method) {
    if (!isNotification) sendError(id, -32600, 'Invalid Request: method must be a string.');
    return;
  }

  if (isNotification) {
    // notifications/initialized, notifications/cancelled, etc. require no response.
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const requested = params && typeof params.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion: requested,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            title: 'Free Agent Router',
            version: SERVER_VERSION,
          },
          instructions: 'Call list_backends to see configured backends. Use ask_backend for a specific backend or ask_with_fallback to try backends in order.',
        });
        return;
      }
      case 'ping': {
        sendResult(id, {});
        return;
      }
      case 'tools/list': {
        sendResult(id, { tools: tools.definitions });
        return;
      }
      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments ?? {};
        if (typeof name !== 'string' || !name) {
          sendError(id, -32602, 'Invalid params: tools/call requires a tool name.');
          return;
        }
        if (name !== 'list_backends' && name !== 'ask_backend' && name !== 'ask_with_fallback') {
          sendError(id, -32602, `Unknown tool: ${name}`);
          return;
        }
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
          sendResult(id, {
            isError: true,
            content: [{ type: 'text', text: 'Tool arguments must be a JSON object.' }],
          });
          return;
        }
        try {
          const result = await tools.callTool(name, args);
          sendResult(id, result);
        } catch (error) {
          if (error instanceof AgentError) {
            sendResult(id, {
              isError: true,
              content: [{ type: 'text', text: error.message }],
              structuredContent: { ok: false, error_type: error.type, message: error.message },
            });
            return;
          }
          log.error('Tool execution crashed', { tool: name, message: error?.message || String(error) });
          sendResult(id, {
            isError: true,
            content: [{ type: 'text', text: 'Internal error while running the tool.' }],
            structuredContent: { ok: false, error_type: 'internal_error' },
          });
        }
        return;
      }
      case 'resources/list': {
        sendResult(id, { resources: [] });
        return;
      }
      case 'prompts/list': {
        sendResult(id, { prompts: [] });
        return;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
        return;
      }
    }
  } catch (error) {
    log.error('Request handling failed', { method, message: error?.message || String(error) });
    if (!isNotification) sendError(id, -32603, 'Internal error');
  }
}

function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (Array.isArray(message)) {
    // JSON-RPC batch support is optional in MCP; handle each entry independently.
    for (const item of message) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        void handleRequest(item);
      } else {
        sendError(null, -32600, 'Invalid Request');
      }
    }
    return;
  }
  if (!message || typeof message !== 'object') {
    sendError(null, -32600, 'Invalid Request');
    return;
  }
  void handleRequest(message);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
  terminal: false,
});

rl.on('line', handleLine);
rl.on('close', () => {
  log.debug('stdin closed; exiting');
  process.exit(0);
});

process.on('uncaughtException', (error) => {
  log.error('Uncaught exception', { message: error?.message || String(error) });
});
process.on('unhandledRejection', (reason) => {
  log.error('Unhandled rejection', { message: reason?.message || String(reason) });
});

log.info('MCP server listening on stdio', { name: SERVER_NAME, version: SERVER_VERSION });
