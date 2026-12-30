#!/usr/bin/env node
/**
 * Small MCP stdio client used for smoke tests and quick terminal checks.
 *
 * Usage:
 *   node scripts/mcp_call.mjs list_backends
 *   node scripts/mcp_call.mjs ask_backend prompt='Reply with exactly: OK' provider=openrouter
 *   node scripts/mcp_call.mjs ask_backend prompt='Reply with exactly: OK' provider=openrouter model=nvidia/nemotron-3.5-lightning:free
 *   node scripts/mcp_call.mjs ask_with_fallback prompt='Reply with exactly: OK' order=freellmapi,openrouter
 *   node scripts/mcp_call.mjs ask_backend '{...raw JSON...}'
 *   node scripts/mcp_call.mjs ask_backend @request.json
 *   node scripts/mcp_call.mjs tools/list
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const serverPath = path.join(projectRoot, 'src', 'server.js');
const serverArgs = [serverPath];

const [, , rawToolName = 'list_backends', ...rawArgTokens] = process.argv;

function parseArguments(tokens) {
  if (tokens.length === 0) return {};
  if (tokens.length === 1) {
    const single = tokens[0];
    if (single === '-') {
      return JSON.parse(fs.readFileSync(0, 'utf8'));
    }
    if (single.startsWith('@')) {
      return JSON.parse(fs.readFileSync(single.slice(1), 'utf8'));
    }
    if (single.trim().startsWith('{')) {
      return JSON.parse(single);
    }
  }
  const args = {};
  for (const token of tokens) {
    const eq = token.indexOf('=');
    if (eq <= 0) {
      throw new Error(`Expected key=value argument, got: ${token}`);
    }
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (key === 'order') {
      args.order = value.split(',').map((item) => item.trim()).filter(Boolean);
    } else if (key === 'model' && (value === '' || value === 'null')) {
      args.model = null;
    } else {
      args[key] = value;
    }
  }
  return args;
}

let requestPayload;
let mode = 'tool';
let toolName = rawToolName;

if (rawToolName === 'tools/list' || rawToolName === 'tools_list') {
  mode = 'tools_list';
} else if (rawToolName === 'initialize') {
  mode = 'initialize';
} else if (rawToolName === 'list_backends') {
  requestPayload = {};
} else {
  try {
    requestPayload = parseArguments(rawArgTokens);
  } catch (error) {
    console.error(`Invalid arguments for ${rawToolName}: ${error.message}`);
    process.exit(2);
  }
}

const child = spawn(process.execPath, serverArgs, {
  cwd: projectRoot,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: process.env,
});

let stderr = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => {
  stderr += chunk;
  if (stderr.length > 100000) stderr = stderr.slice(-100000);
});

const timeoutMs = Number(process.env.MCP_CALL_TIMEOUT_MS || 300000);
const timer = setTimeout(() => {
  console.error(`Timed out waiting for MCP response after ${timeoutMs}ms`);
  try { child.kill(); } catch { /* ignore */ }
  process.exit(124);
}, timeoutMs);

let finished = false;
let nextId = 1;
const pending = new Map();

function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
  });
}

function finish(code) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  try { child.stdin.end(); } catch { /* ignore */ }
  try { child.kill(); } catch { /* ignore */ }
  process.exitCode = code;
  setTimeout(() => process.exit(code), 50).unref();
}

const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    console.error(`Non-JSON output from server: ${trimmed.slice(0, 300)}`);
    finish(3);
    return;
  }
  if (message.id !== undefined && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
    else resolve(message.result);
  }
});

child.on('error', (error) => {
  console.error(`Failed to start server: ${error.message}`);
  finish(3);
});
child.on('exit', (code) => {
  if (finished) return;
  if (pending.size > 0) {
    console.error(`Server exited (code ${code}) before answering.`);
    if (stderr.trim()) console.error(stderr.trim());
    finish(3);
  }
});

async function main() {
  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'free-agent-router-smoke', version: '1.0.0' },
  });
  if (mode === 'initialize') {
    console.log(JSON.stringify(init, null, 2));
    finish(0);
    return;
  }
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  if (mode === 'tools_list') {
    const listed = await request('tools/list', {});
    console.log(JSON.stringify(listed, null, 2));
    finish(0);
    return;
  }
  const result = await request('tools/call', { name: toolName, arguments: requestPayload });
  const text = (result.content || [])
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
  if (text) console.log(text);
  else console.log(JSON.stringify(result, null, 2));
  finish(result.isError ? 1 : 0);
}

main().catch((error) => {
  console.error(error.message);
  if (stderr.trim()) console.error(stderr.trim());
  finish(3);
});
