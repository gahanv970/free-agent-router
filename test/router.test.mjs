import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { loadConfig, expandPath, ConfigError } from '../src/config.js';
import { createRegistry } from '../src/registry.js';
import { createTools } from '../src/tools.js';
import { AgentError } from '../src/errors.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, '..');
const fixturePath = path.join(testDir, 'fixtures', 'echo-cli.mjs');
const serverPath = path.join(projectRoot, 'src', 'server.js');

function startMockServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const json = (status, payload) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const url = new URL(req.url, 'http://127.0.0.1');
      const prefix = url.pathname.split('/')[1];

      if (url.pathname.endsWith('/models')) {
        if (req.headers.authorization !== 'Bearer test-token') {
          return json(401, { error: { message: 'invalid api key' } });
        }
        if (prefix === 'ok') {
          return json(200, {
            data: [
              { id: 'mock-ok', pricing: { prompt: '0', completion: '0' } },
              { id: 'mock-paid', pricing: { prompt: '0.0001', completion: '0.0002' } },
              { id: 'mock-free-2', pricing: { prompt: '0', completion: '0' } },
            ],
          });
        }
        if (prefix === 'rate') {
          return json(200, {
            data: [
              { id: 'mock-rate', available: true },
              { id: 'mock-rate-2', available: false },
            ],
          });
        }
        return json(200, { data: [] });
      }

      if (url.pathname.endsWith('/chat/completions') && req.method === 'POST') {
        if (req.headers.authorization !== 'Bearer test-token') {
          return json(401, { error: { message: 'invalid api key' } });
        }
        if (prefix === 'ok') {
          return json(200, {
            model: 'mock-ok',
            choices: [{ message: { role: 'assistant', content: 'OK from ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
          });
        }
        if (prefix === 'rate') {
          return json(429, { error: { message: 'Rate limit exceeded' } });
        }
        if (prefix === 'slow') {
          setTimeout(() => json(200, { model: 'mock-slow', choices: [{ message: { content: 'late' } }] }), 700);
          return;
        }
        if (prefix === 'bad') {
          return json(400, { error: { message: 'model not found' } });
        }
        if (prefix === 'empty') {
          return json(200, { model: 'mock-empty', choices: [{ message: { content: '' } }] });
        }
      }

      json(404, { error: { message: 'not found' } });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

function makeConfig(baseUrl) {
  const httpProvider = (id, prefix, extra = {}) => ({
    type: 'http',
    label: `Mock ${id}`,
    baseUrl: `${baseUrl}/${prefix}/v1`,
    defaultModel: `mock-${prefix}`,
    timeoutMs: 2000,
    auth: { type: 'bearer', env: 'FAR_TEST_TOKEN', required: true },
    ...extra,
  });

  return {
    defaults: {
      timeoutMs: 10000,
      healthTimeoutMs: 2000,
      fallbackOn: ['timeout', 'rate_limited', 'unavailable', 'not_installed', 'auth', 'invalid_output'],
    },
    fallbackOrder: ['rate', 'slow', 'missing', 'ok'],
    providers: {
      rate: httpProvider('rate', 'rate'),
      slow: httpProvider('slow', 'slow', { timeoutMs: 150 }),
      missing: { type: 'cli', label: 'Missing CLI', command: 'definitely-not-installed-far-test' },
      ok: httpProvider('ok', 'ok', {
        auth: { type: 'bearer', env: 'FAR_TEST_TOKEN', required: true },
      }),
      bad: httpProvider('bad', 'bad', {
        auth: { type: 'bearer', env: 'FAR_TEST_TOKEN', required: true },
      }),
      empty: httpProvider('empty', 'empty', {
        auth: { type: 'bearer', env: 'FAR_TEST_TOKEN', required: true },
      }),
      unauth: httpProvider('unauth', 'ok', {
        auth: { type: 'bearer', env: 'FAR_TEST_MISSING_TOKEN', required: true },
      }),
      echo: {
        type: 'cli',
        label: 'Echo CLI',
        command: process.execPath,
        versionArgs: [fixturePath, '--version'],
        versionRegex: '(\\d+\\.\\d+\\.\\d+)',
        args: [fixturePath, '--echo', '{model}'],
        promptMode: 'stdin',
        defaultModel: 'echo-1',
        timeoutMs: 5000,
      },
      jsoncli: {
        type: 'cli',
        label: 'JSON CLI',
        command: process.execPath,
        versionArgs: [fixturePath, '--version'],
        args: [fixturePath, '--json', '{model}'],
        promptMode: 'stdin',
        defaultModel: 'json-1',
        output: { type: 'json', jsonPath: 'result.text' },
        timeoutMs: 5000,
      },
      clirate: {
        type: 'cli',
        label: 'Rate Limited CLI',
        command: process.execPath,
        versionArgs: [fixturePath, '--version'],
        args: [fixturePath, '--rate-limit'],
        promptMode: 'stdin',
        timeoutMs: 5000,
      },
      clislow: {
        type: 'cli',
        label: 'Slow CLI',
        command: process.execPath,
        versionArgs: [fixturePath, '--version'],
        args: [fixturePath, '--sleep', '600'],
        promptMode: 'stdin',
        timeoutMs: 150,
      },
      disabled: httpProvider('disabled', 'ok', {
        enabled: false,
        defaultModel: 'mock-ok',
      }),
    },
  };
}

function tempConfigFile(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'far-test-'));
  const file = path.join(dir, 'providers.json');
  fs.writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
  return { dir, file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function spawnMcpServer(configPath, extraEnv = {}) {
  const child = spawn(process.execPath, [serverPath], {
    cwd: projectRoot,
    env: {
      ...process.env,
      FREE_AGENT_ROUTER_CONFIG: configPath,
      FREE_AGENT_ROUTER_LOG_LEVEL: 'debug',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stdoutLines = [];
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = [];
  rl.on('line', (line) => {
    stdoutLines.push(line);
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { /* tested explicitly later */ }
    const index = waiters.findIndex((waiter) => waiter.predicate(parsed));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      waiter.resolve(parsed);
    }
  });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return {
    child,
    stdoutLines,
    get stderr() { return stderr; },
    exited,
    send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    waitFor(predicate, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for MCP message. stderr=${stderr}`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        });
      });
    },
    close() {
      child.stdin.end();
    },
  };
}

let mock;
let temp;
let previousToken;

test.before(async () => {
  previousToken = process.env.FAR_TEST_TOKEN;
  process.env.FAR_TEST_TOKEN = 'test-token';
  delete process.env.FAR_TEST_MISSING_TOKEN;
  mock = await startMockServer();
  temp = tempConfigFile(makeConfig(mock.baseUrl));
});

test.after(async () => {
  if (previousToken === undefined) delete process.env.FAR_TEST_TOKEN;
  else process.env.FAR_TEST_TOKEN = previousToken;
  temp?.cleanup();
  await mock?.close();
});

function getRegistry() {
  return createRegistry(loadConfig(temp.file));
}

test('config validation rejects malformed registries and expands paths', () => {
  assert.throws(() => loadConfig(path.join(temp.dir, 'missing.json')), ConfigError);
  const bad = tempConfigFile({
    providers: {
      x: { type: 'http', baseUrl: 'http://127.0.0.1:1' },
    },
    fallbackOrder: ['nope'],
  });
  try {
    assert.throws(() => loadConfig(bad.file), /unknown provider "nope"/);
  } finally {
    bad.cleanup();
  }
  assert.equal(expandPath('~/x', { home: 'C:\\Users\\demo', baseDir: 'C:\\base' }), path.join('C:\\Users\\demo', 'x'));
  assert.equal(expandPath('${FAR_TEST_PATH}/y', { env: { FAR_TEST_PATH: 'C:\\data' }, baseDir: 'C:\\base' }), path.resolve('C:\\data', 'y'));
});

test('HTTP adapter succeeds, sends bearer auth, and reports model counts', async () => {
  const registry = getRegistry();
  const ok = registry.get('ok');
  const health = await ok.healthCheck();
  assert.equal(health.ok, true);
  assert.equal(health.status, 'ready');
  assert.equal(health.models.total, 3);
  assert.equal(health.models.free, 2);
  assert.equal(health.authenticated, true);

  const result = await ok.ask({ prompt: 'hello' });
  assert.equal(result.text, 'OK from ok');
  assert.equal(result.model, 'mock-ok');
  assert.equal(result.usage.total_tokens, 5);
  const chatRequest = mock.requests.filter((r) => r.url === '/ok/v1/chat/completions').pop();
  assert.equal(chatRequest.headers.authorization, 'Bearer test-token');
  const requestBody = JSON.parse(chatRequest.body);
  assert.equal(requestBody.messages[0].content, 'hello');
  assert.equal(requestBody.max_tokens, 1024);
});

test('HTTP errors are short, readable, and typed', async () => {
  const registry = getRegistry();

  await assert.rejects(
    () => registry.get('rate').ask({ prompt: 'hi' }),
    (error) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.type, 'rate_limited');
      assert.match(error.message, /HTTP 429/);
      assert.ok(error.message.length < 160);
      return true;
    },
  );

  await assert.rejects(
    () => registry.get('slow').ask({ prompt: 'hi' }),
    (error) => {
      assert.equal(error.type, 'timeout');
      assert.match(error.message, /timed out/);
      return true;
    },
  );

  await assert.rejects(
    () => registry.get('bad').ask({ prompt: 'hi' }),
    (error) => {
      assert.equal(error.type, 'bad_request');
      assert.match(error.message, /HTTP 400/);
      assert.match(error.message, /model not found/);
      return true;
    },
  );

  await assert.rejects(
    () => registry.get('empty').ask({ prompt: 'hi' }),
    (error) => {
      assert.equal(error.type, 'invalid_output');
      return true;
    },
  );

  await assert.rejects(
    () => registry.get('unauth').ask({ prompt: 'hi' }),
    (error) => {
      assert.equal(error.type, 'auth');
      assert.match(error.message, /has no API key/);
      return true;
    },
  );

  const unauthHealth = await registry.get('unauth').healthCheck();
  assert.equal(unauthHealth.ok, false);
  assert.equal(unauthHealth.status, 'needs_auth');
  assert.equal(unauthHealth.authenticated, false);
});

test('CLI adapter handles stdin agents, JSON output, missing binaries, rate limits, and timeouts', async () => {
  const registry = getRegistry();

  const echoHealth = await registry.get('echo').healthCheck();
  assert.equal(echoHealth.ok, true);
  assert.equal(echoHealth.status, 'ready');
  assert.equal(echoHealth.version, '1.2.3');
  assert.equal(echoHealth.installed, true);

  const echoResult = await registry.get('echo').ask({ prompt: 'ping' });
  assert.equal(echoResult.text, 'echo:echo-1:ping');
  assert.equal(echoResult.model, 'echo-1');

  const echoModel = await registry.get('echo').ask({ prompt: 'ping', model: 'echo-2' });
  assert.equal(echoModel.text, 'echo:echo-2:ping');

  const jsonResult = await registry.get('jsoncli').ask({ prompt: 'ping' });
  assert.equal(jsonResult.text, 'json:json-1:ping');

  const missingHealth = await registry.get('missing').healthCheck();
  assert.equal(missingHealth.ok, false);
  assert.equal(missingHealth.status, 'not_installed');
  assert.equal(missingHealth.installed, false);
  await assert.rejects(
    () => registry.get('missing').ask({ prompt: 'ping' }),
    (error) => {
      assert.equal(error.type, 'not_installed');
      assert.match(error.message, /binary not found/);
      return true;
    },
  );

  await assert.rejects(
    () => registry.get('clirate').ask({ prompt: 'ping' }),
    (error) => {
      assert.equal(error.type, 'rate_limited');
      assert.match(error.message, /rate-limited/);
      return true;
    },
  );

  await assert.rejects(
    () => registry.get('clislow').ask({ prompt: 'ping' }),
    (error) => {
      assert.equal(error.type, 'timeout');
      assert.match(error.message, /timed out/);
      return true;
    },
  );
});

test('list_backends lists every configured backend and its state', async () => {
  const registry = getRegistry();
  const tools = createTools(registry);
  const result = await tools.callTool('list_backends', {});
  assert.equal(result.isError, undefined);
  const text = result.content[0].text;
  for (const id of registry.ids) assert.match(text, new RegExp(`- ${id} \\[`));
  assert.match(text, /- ok \[http\] - READY/);
  assert.match(text, /- missing \[cli\] - NOT_INSTALLED/);
  assert.match(text, /- unauth \[http\] - NEEDS_AUTH/);
  assert.match(text, /- disabled \[http\] - DISABLED/);
  assert.equal(result.structuredContent.backends.length, registry.ids.length);
  assert.equal(result.structuredContent.backends.find((b) => b.id === 'missing').ready, false);
});

test('ask_backend validates input and returns structured success/error results', async () => {
  const tools = createTools(getRegistry());

  const ok = await tools.callTool('ask_backend', { prompt: 'hello', provider: 'ok' });
  assert.equal(ok.isError, undefined);
  assert.match(ok.content[0].text, /^provider: ok\nmodel: mock-ok\nelapsed: /);
  assert.match(ok.content[0].text, /OK from ok$/);
  assert.equal(ok.structuredContent.ok, true);
  assert.equal(ok.structuredContent.text, 'OK from ok');

  const rate = await tools.callTool('ask_backend', { prompt: 'hello', provider: 'rate' });
  assert.equal(rate.isError, true);
  assert.match(rate.content[0].text, /HTTP 429/);
  assert.equal(rate.structuredContent.error_type, 'rate_limited');

  const unknown = await tools.callTool('ask_backend', { prompt: 'hello', provider: 'nope' });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown backend "nope"/);

  const emptyPrompt = await tools.callTool('ask_backend', { prompt: '   ', provider: 'ok' });
  assert.equal(emptyPrompt.isError, true);
  assert.match(emptyPrompt.content[0].text, /prompt must be a non-empty string/);

  const disabled = await tools.callTool('ask_backend', { prompt: 'hello', provider: 'disabled' });
  assert.equal(disabled.isError, true);
  assert.match(disabled.content[0].text, /disabled in providers\.json/);

  const echo = await tools.callTool('ask_backend', { prompt: 'hi', provider: 'echo', model: 'echo-9' });
  assert.match(echo.content[0].text, /echo:echo-9:hi$/);
});

test('ask_with_fallback falls back on rate limit, timeout, and missing CLI then succeeds', async () => {
  const tools = createTools(getRegistry());
  const ok = await tools.callTool('ask_with_fallback', { prompt: 'hello' });
  assert.equal(ok.isError, undefined);
  const text = ok.content[0].text;
  assert.match(text, /^answered_by: ok/);
  assert.match(text, /attempts: rate \[rate_limited\] -> slow \[timeout\] -> missing \[not_installed\] -> ok \[ok\]/);
  assert.match(text, /OK from ok$/);
  const attempts = ok.structuredContent.attempts;
  assert.deepEqual(attempts.map((a) => [a.provider, a.status === 'ok' ? 'ok' : a.error_type]), [
    ['rate', 'rate_limited'],
    ['slow', 'timeout'],
    ['missing', 'not_installed'],
    ['ok', 'ok'],
  ]);
});

test('ask_with_fallback honors an explicit order and reports all failures', async () => {
  const tools = createTools(getRegistry());

  const explicit = await tools.callTool('ask_with_fallback', { prompt: 'hi', order: ['echo', 'ok'] });
  assert.equal(explicit.isError, undefined);
  assert.match(explicit.content[0].text, /^answered_by: echo/);
  assert.match(explicit.content[0].text, /echo:echo-1:hi$/);

  const allFail = await tools.callTool('ask_with_fallback', {
    prompt: 'hello',
    order: ['rate', 'slow', 'missing'],
  });
  assert.equal(allFail.isError, true);
  assert.match(allFail.content[0].text, /^All 3 backend attempt\(s\) failed\./);
  assert.match(allFail.content[0].text, /rate: rate_limited/);
  assert.match(allFail.content[0].text, /slow: timeout/);
  assert.match(allFail.content[0].text, /missing: not_installed/);
  assert.equal(allFail.structuredContent.attempts.length, 3);

  const nonFallback = await tools.callTool('ask_with_fallback', { prompt: 'hello', order: ['bad', 'ok'] });
  assert.equal(nonFallback.isError, true);
  assert.match(nonFallback.content[0].text, /not configured for fallback/);
  assert.equal(nonFallback.structuredContent.attempts.length, 1);

  const badOrder = await tools.callTool('ask_with_fallback', { prompt: 'hello', order: ['nope'] });
  assert.equal(badOrder.isError, true);
  assert.match(badOrder.content[0].text, /unknown backend "nope"/);

  const emptyOrder = await tools.callTool('ask_with_fallback', { prompt: 'hello', order: [] });
  assert.equal(emptyOrder.isError, true);
  assert.match(emptyOrder.content[0].text, /at least one backend id/);
});

test('MCP stdio server speaks JSON-RPC, exposes exactly three tools, logs only to stderr', async () => {
  const mcp = spawnMcpServer(temp.file);
  try {
    const initPromise = mcp.waitFor((msg) => msg?.id === 1);
    mcp.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'node-test', version: '1.0.0' },
      },
    });
    const init = await initPromise;
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'free-agent-router');
    assert.ok(init.result.capabilities.tools);

    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const listPromise = mcp.waitFor((msg) => msg?.id === 2);
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listed = await listPromise;
    const names = listed.result.tools.map((tool) => tool.name);
    assert.deepEqual(names, ['list_backends', 'ask_backend', 'ask_with_fallback']);

    const backendsPromise = mcp.waitFor((msg) => msg?.id === 3);
    mcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_backends', arguments: {} } });
    const backends = await backendsPromise;
    const backendsText = backends.result.content[0].text;
    for (const id of ['ok', 'rate', 'slow', 'missing', 'echo', 'disabled']) {
      assert.match(backendsText, new RegExp(`- ${id} \\[`));
    }

    const fallbackPromise = mcp.waitFor((msg) => msg?.id === 4);
    mcp.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'ask_with_fallback', arguments: { prompt: 'hello' } },
    });
    const fallback = await fallbackPromise;
    assert.equal(fallback.result.isError, undefined);
    assert.match(fallback.result.content[0].text, /^answered_by: ok/);
    assert.match(fallback.result.content[0].text, /OK from ok$/);

    const pingPromise = mcp.waitFor((msg) => msg?.id === 5);
    mcp.send({ jsonrpc: '2.0', id: 5, method: 'ping' });
    assert.deepEqual((await pingPromise).result, {});

    const unknownMethodPromise = mcp.waitFor((msg) => msg?.id === 6);
    mcp.send({ jsonrpc: '2.0', id: 6, method: 'does/not/exist' });
    const unknownMethod = await unknownMethodPromise;
    assert.equal(unknownMethod.error.code, -32601);

    const unknownToolPromise = mcp.waitFor((msg) => msg?.id === 7);
    mcp.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope', arguments: {} } });
    const unknownTool = await unknownToolPromise;
    assert.equal(unknownTool.error.code, -32602);

    // Malformed JSON gets a parse error and does not poison the stream.
    mcp.child.stdin.write('{ this is not json\n');
    const parseError = await mcp.waitFor((msg) => msg?.id === null && msg?.error?.code === -32700);
    assert.equal(parseError.error.message, 'Parse error');

    const resourcePromise = mcp.waitFor((msg) => msg?.id === 8);
    mcp.send({ jsonrpc: '2.0', id: 8, method: 'resources/list' });
    const resources = await resourcePromise;
    assert.deepEqual(resources.result.resources, []);

    mcp.close();
    const exit = await Promise.race([
      mcp.exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit')), 5000)),
    ]);
    assert.equal(exit.code, 0);

    // Every stdout line must be a valid JSON-RPC frame, never a log line.
    assert.ok(mcp.stdoutLines.length >= 9);
    for (const line of mcp.stdoutLines) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.jsonrpc, '2.0');
    }
    assert.match(mcp.stderr, /\[free-agent-router\]/);
    assert.match(mcp.stderr, /MCP server listening on stdio/);
  } finally {
    if (mcp.child.exitCode === null) mcp.child.kill();
  }
});
