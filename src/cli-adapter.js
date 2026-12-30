import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { AgentError, firstLine, formatDuration } from './errors.js';
import { expandPath } from './config.js';
import { log } from './log.js';

const WINDOWS_DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath) {
  if (!isFile(filePath)) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsPathExtensions() {
  const raw = process.env.PATHEXT || WINDOWS_DEFAULT_PATHEXT;
  const exts = raw.split(';').map((ext) => ext.trim()).filter(Boolean);
  return exts.length ? exts : ['.COM', '.EXE', '.BAT', '.CMD'];
}

function hasPathSeparator(value) {
  return /[\\/]/.test(value) || /^[A-Za-z]:/.test(value) || value.startsWith('~');
}

function resolveFromPath(name) {
  const pathValue = process.env.PATH || process.env.Path || '';
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  const names = [];
  if (process.platform === 'win32' && path.extname(name)) {
    names.push(name);
  } else if (process.platform === 'win32') {
    // Never select an extensionless POSIX shim on Windows: it cannot be spawned directly.
    for (const ext of windowsPathExtensions()) names.push(`${name}${ext}`);
  } else {
    names.push(name);
  }
  for (const dir of dirs) {
    for (const candidateName of names) {
      const candidate = path.join(dir, candidateName);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function resolveExecutable(definition, baseDir) {
  const candidates = [];
  if (typeof definition.command === 'string' && definition.command.trim()) {
    candidates.push({ raw: definition.command.trim(), origin: 'command' });
  }
  if (Array.isArray(definition.commandFallbacks)) {
    for (const item of definition.commandFallbacks) {
      if (typeof item === 'string' && item.trim()) candidates.push({ raw: item.trim(), origin: 'fallback' });
    }
  }

  const matches = [];
  for (const candidate of candidates) {
    const raw = candidate.raw;
    if (hasPathSeparator(raw)) {
      const expanded = expandPath(raw, { baseDir, optional: true });
      if (!expanded) continue;
      const exts = process.platform === 'win32' && !path.extname(expanded)
        ? windowsPathExtensions()
        : [''];
      for (const ext of exts) {
        const full = `${expanded}${ext}`;
        if (isExecutableFile(full)) {
          matches.push({ path: full, origin: candidate.origin, configured: raw });
          break;
        }
      }
      continue;
    }
    const found = resolveFromPath(raw);
    if (found) matches.push({ path: found, origin: candidate.origin, configured: raw });
  }
  if (matches.length === 0) return null;
  // A PTY driver needs a native executable, not an npm .cmd shim, when both exist.
  if (definition.pty) {
    const native = matches.find((item) => !/\.(cmd|bat)$/i.test(item.path));
    if (native) return native;
  }
  return matches[0];
}

function quoteForCmd(value) {
  const text = String(value);
  if (text === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(text)) return text;
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * Build a spawn spec. On Windows, .cmd/.bat shims must run through cmd.exe.
 */
function buildSpawnSpec(executablePath, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executablePath)) {
    const commandLine = [executablePath, ...args].map(quoteForCmd).join(' ');
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      windowsVerbatimArguments: true,
      viaShellShim: true,
    };
  }
  return { command: executablePath, args, windowsVerbatimArguments: false, viaShellShim: false };
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try { child.kill(); } catch { /* ignore */ }
      });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function runCapture(executablePath, args, options = {}) {
  const {
    timeoutMs = 10000,
    cwd,
    env = process.env,
    stdin,
  } = options;
  const spec = buildSpawnSpec(executablePath, args);
  return new Promise((resolve) => {
    let settled = false;
    let child;
    let timer = null;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const MAX_CAPTURE = 1024 * 1024;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    try {
      child = spawn(spec.command, spec.args, {
        cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: error });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, Math.max(1, timeoutMs));

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.slice(0, MAX_CAPTURE - stdout.length);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.slice(0, MAX_CAPTURE - stderr.length);
    });
    child.on('error', (error) => {
      finish({ code: null, stdout, stderr, timedOut, spawnError: error });
    });
    child.on('close', (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut, spawnError: null });
    });

    child.stdin.on('error', () => { /* EPIPE when the child exits early */ });
    if (typeof stdin === 'string') {
      child.stdin.end(stdin);
    } else {
      child.stdin.end();
    }
  });
}

function substituteArgs(templateArgs, values) {
  const args = Array.isArray(templateArgs) ? templateArgs.map((item) => String(item)) : [];
  return args.map((arg) => arg.replace(/\{(workspace|cwd|prompt|model)\}/g, (match, key) => {
    const replacement = values[key];
    return replacement === undefined || replacement === null ? match : String(replacement);
  }));
}

function buildEnvironment(definition) {
  const env = { ...process.env };
  if (definition.env && typeof definition.env === 'object') {
    for (const [key, value] of Object.entries(definition.env)) {
      if (value !== undefined && value !== null) env[key] = String(value);
    }
  }
  return env;
}

function evaluateJsonFileAuth(authCheck, baseDir) {
  const filePath = expandPath(authCheck.path, { baseDir, optional: true });
  if (!filePath) return { signed_in: false, reason: `Credential path is not configured correctly.` };
  if (!isFile(filePath)) {
    return { signed_in: false, reason: `Credentials file not found at ${filePath}.` };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return { signed_in: false, reason: 'Credentials file is not valid JSON.' };
  }
  const profileName = typeof authCheck.profile === 'string' && authCheck.profile ? authCheck.profile : 'default';
  const profile = parsed && typeof parsed === 'object' ? parsed[profileName] : null;
  if (!profile || typeof profile !== 'object') {
    return { signed_in: false, reason: `No "${profileName}" profile in credentials file.` };
  }
  const tokenFields = Array.isArray(authCheck.tokenFields) ? authCheck.tokenFields : [];
  const markerFields = Array.isArray(authCheck.markerFields) ? authCheck.markerFields : [];
  const hasToken = tokenFields.some((field) => typeof profile[field] === 'string' && profile[field].trim());
  const hasMarker = markerFields.some((field) => typeof profile[field] === 'string' && profile[field].trim());
  if (hasToken || hasMarker) return { signed_in: true };
  return { signed_in: false, reason: 'Credentials file has no token or token-store marker.' };
}

function rateLimitMessage(label, detail) {
  const suffix = detail ? ` (${detail})` : '';
  return `${label} rate-limited the request${suffix}. Try again shortly or use ask_with_fallback.`;
}

export function createCliAdapter(definition, { defaults, baseDir }) {
  const id = definition.id;
  const label = definition.label;
  const callTimeoutMs = Number(definition.timeoutMs ?? defaults.timeoutMs ?? 120000);
  const healthTimeoutMs = Number(definition.healthTimeoutMs ?? defaults.healthTimeoutMs ?? 8000);
  const pty = definition.pty && typeof definition.pty === 'object' ? definition.pty : null;
  let driverCheckPromise = null;

  function installHint() {
    return typeof definition.installHint === 'string' && definition.installHint.trim()
      ? ` Install it (${definition.installHint.trim()}) or update providers.json.`
      : ' Install it or update providers.json.';
  }

  function notInstalledError() {
    return new AgentError('not_installed', `${label} CLI binary not found.${installHint()}`);
  }

  function resolvePython() {
    const raw = typeof pty?.python === 'string' && pty.python.trim() ? pty.python.trim() : 'python';
    if (hasPathSeparator(raw)) {
      return expandPath(raw, { baseDir, optional: true }) || raw;
    }
    return resolveFromPath(raw) || raw;
  }

  function checkDriverDependencies() {
    if (!pty) return Promise.resolve({ ok: true, python: null });
    if (driverCheckPromise) return driverCheckPromise;
    driverCheckPromise = (async () => {
      const python = resolvePython();
      const result = await runCapture(
        python,
        ['-c', 'import winpty, pyte; print("ok")'],
        { timeoutMs: 5000, cwd: baseDir },
      );
      if (result.spawnError) {
        return {
          ok: false,
          python,
          error: `${label} PTY driver requires Python 3 (${python} not found). Install Python and run: python -m pip install -r requirements.txt`,
        };
      }
      if (result.timedOut) {
        return { ok: false, python, error: `${label} PTY driver dependency check timed out.` };
      }
      if (result.code !== 0 || !result.stdout.includes('ok')) {
        return {
          ok: false,
          python,
          error: `${label} PTY driver dependencies are missing. Run: python -m pip install -r requirements.txt`,
        };
      }
      return { ok: true, python };
    })();
    return driverCheckPromise;
  }

  async function healthCheck() {
    const started = Date.now();
    const base = {
      id,
      label,
      type: 'cli',
      enabled: definition.enabled,
      default_model: definition.defaultModel || null,
      installed: false,
      reachable: false,
      authenticated: null,
    };

    if (!definition.enabled) {
      return { ...base, ok: false, status: 'disabled', error: `${label} is disabled in providers.json.` };
    }

    const resolved = resolveExecutable(definition, baseDir);
    if (!resolved) {
      return { ...base, ok: false, status: 'not_installed', error: notInstalledError().message };
    }

    base.installed = true;
    base.reachable = true;
    base.command = resolved.path;
    base.command_origin = resolved.origin;

    const versionArgs = Array.isArray(definition.versionArgs) ? definition.versionArgs : ['--version'];
    const versionResult = await runCapture(resolved.path, versionArgs, {
      timeoutMs: healthTimeoutMs,
      cwd: baseDir,
      env: buildEnvironment(definition),
    });

    if (versionResult.spawnError) {
      base.installed = false;
      base.reachable = false;
      return { ...base, ok: false, status: 'not_installed', error: notInstalledError().message };
    }
    if (versionResult.timedOut) {
      return {
        ...base,
        ok: false,
        status: 'timeout',
        error: `${label} CLI did not answer ${versionArgs.join(' ')} within ${formatDuration(healthTimeoutMs)}.`,
      };
    }
    if (versionResult.code !== 0) {
      return {
        ...base,
        ok: false,
        status: 'error',
        error: `${label} CLI was found at ${resolved.path} but exited with code ${versionResult.code}.`,
      };
    }

    const combined = `${versionResult.stdout}\n${versionResult.stderr}`;
    let version = '';
    if (typeof definition.versionRegex === 'string' && definition.versionRegex) {
      try {
        const match = combined.match(new RegExp(definition.versionRegex));
        if (match) version = match[1] || match[0];
      } catch {
        // fall through to plain text parsing
      }
    }
    if (!version) {
      version = combined.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || 'unknown';
    }
    base.version = version;

    if (definition.authCheck && definition.authCheck.type === 'json-file') {
      const auth = evaluateJsonFileAuth(definition.authCheck, baseDir);
      base.authenticated = auth.signed_in;
      if (!auth.signed_in) {
        const loginHint = typeof definition.loginHint === 'string' && definition.loginHint.trim()
          ? ` Run: ${definition.loginHint.trim()}`
          : '';
        return {
          ...base,
          ok: false,
          status: 'needs_auth',
          error: `${label} is installed (${version}) but not signed in.${loginHint}`,
        };
      }
    }

    if (pty) {
      const driver = await checkDriverDependencies();
      base.driver = { ready: driver.ok, python: driver.python };
      if (!driver.ok) {
        return {
          ...base,
          ok: false,
          status: 'driver_missing',
          error: driver.error,
          elapsed_ms: Date.now() - started,
        };
      }
    }

    return {
      ...base,
      ok: true,
      status: 'ready',
      authenticated: definition.authCheck ? base.authenticated : null,
      elapsed_ms: Date.now() - started,
    };
  }

  async function askPty({ prompt, model }) {
    const started = Date.now();
    if (model !== undefined && model !== null && String(model).trim() && pty.supportsModel !== true) {
      throw new AgentError('unsupported', `${label} uses its CLI's active model; omit the model parameter.`);
    }
    const resolved = resolveExecutable(definition, baseDir);
    if (!resolved) throw notInstalledError();
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved.path)) {
      throw new AgentError(
        'not_installed',
        `${label} resolved to a shell shim (${resolved.path}); the PTY driver needs the native executable. Configure commandFallbacks in providers.json.`,
      );
    }

    const driverPath = expandPath(pty.driver, { baseDir, optional: true });
    if (!driverPath || !isFile(driverPath)) {
      throw new AgentError('unavailable', `${label} PTY driver script was not found: ${pty.driver}`);
    }

    const workspaceRoot = expandPath(
      typeof pty.workspaceRoot === 'string' && pty.workspaceRoot
        ? pty.workspaceRoot
        : '~/.free-agent-router/freebuff-workspaces',
      { baseDir },
    );
    const configDir = expandPath(
      typeof pty.configDir === 'string' && pty.configDir ? pty.configDir : '~/.config/manicode',
      { baseDir },
    );
    const runName = `farrun-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const workspace = path.join(workspaceRoot, runName);
    const chatProjectDir = path.join(configDir, 'projects', runName);

    fs.mkdirSync(workspace, { recursive: true });
    try {
      fs.writeFileSync(path.join(workspace, 'README.md'), '# free-agent-router scratch workspace\n', 'utf8');
    } catch {
      // workspace still usable
    }

    const timeoutMs = callTimeoutMs;
    const readyTimeoutMs = Number(pty.readyTimeoutMs ?? 30000);
    const python = resolvePython();
    const args = substituteArgs(pty.args, { workspace, cwd: workspace });
    const markers = pty.markers && typeof pty.markers === 'object' ? pty.markers : {};
    const ptyEnv = {
      ...(definition.env && typeof definition.env === 'object' ? definition.env : {}),
      ...(pty.env && typeof pty.env === 'object' ? pty.env : {}),
    };
    const request = {
      command: resolved.path,
      args,
      cwd: workspace,
      env: ptyEnv,
      prompt,
      timeoutMs,
      readyTimeoutMs,
      cols: Number(pty.cols ?? 130),
      rows: Number(pty.rows ?? 45),
      pasteSettleMs: Number(pty.pasteSettleMs ?? 350),
      configDir,
      projectName: runName,
      markers: {
        ready: Array.isArray(markers.ready) ? markers.ready : undefined,
        login: Array.isArray(markers.login) ? markers.login : undefined,
        busy: Array.isArray(markers.busy) ? markers.busy : undefined,
        idle: Array.isArray(markers.idle) ? markers.idle : undefined,
      },
    };

    log.debug('Starting PTY CLI driver', { provider: id, workspace: runName, timeout_ms: timeoutMs });

    const driverTimeoutMs = timeoutMs + readyTimeoutMs + 15000;
    let result;
    try {
      result = await runCapture(python, [driverPath], {
        timeoutMs: driverTimeoutMs,
        cwd: baseDir,
        env: process.env,
        stdin: JSON.stringify(request),
      });
    } finally {
      // The chat folder is unique to this run; clean both scratch locations.
      // Windows can hold file handles briefly after the PTY child dies, so retry.
      await Promise.all([
        fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => {}),
        fs.promises.rm(chatProjectDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => {}),
      ]);
    }

    if (result.spawnError) {
      throw new AgentError('unavailable', `${label} PTY driver could not start Python (${python}). Ensure Python is installed.`);
    }
    if (result.timedOut) {
      throw new AgentError('timeout', `${label} timed out after ${formatDuration(timeoutMs)}.`);
    }

    const responseLine = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop();
    let response;
    try {
      response = JSON.parse(responseLine || '');
    } catch {
      const detail = firstLine(result.stderr || result.stdout, 180);
      throw new AgentError(
        'unavailable',
        `${label} PTY driver failed (exit ${result.code ?? 'unknown'})${detail ? `: ${detail}` : '.'}`,
      );
    }

    if (!response.ok) {
      const errorType = typeof response.errorType === 'string' && response.errorType
        ? response.errorType
        : 'unavailable';
      const message = typeof response.message === 'string' && response.message.trim()
        ? firstLine(response.message, 300)
        : `${label} failed.`;
      throw new AgentError(errorType, message);
    }

    const text = typeof response.text === 'string' ? response.text.trim() : '';
    if (!text) throw new AgentError('invalid_output', `${label} returned an empty response.`);

    return {
      provider: id,
      label,
      type: 'cli',
      model: response.model || definition.defaultModel || null,
      text,
      elapsedMs: Date.now() - started,
      usage: null,
    };
  }

  async function askScripted({ prompt, model }) {
    const started = Date.now();
    const resolved = resolveExecutable(definition, baseDir);
    if (!resolved) throw notInstalledError();

    const templateArgs = Array.isArray(definition.args) ? definition.args.map((item) => String(item)) : [];
    const hasPromptPlaceholder = templateArgs.some((arg) => arg.includes('{prompt}'));
    const hasModelPlaceholder = templateArgs.some((arg) => arg.includes('{model}'));
    const promptMode = definition.promptMode === 'arg' || hasPromptPlaceholder ? 'arg' : 'stdin';
    const wantsModel = typeof model === 'string' && model.trim().length > 0;
    if (wantsModel && !hasModelPlaceholder) {
      throw new AgentError('unsupported', `${label} has no {model} placeholder in args; omit the model parameter.`);
    }
    const cwd = definition.cwd ? expandPath(definition.cwd, { baseDir }) : baseDir;
    const values = {
      prompt,
      model: wantsModel ? model.trim() : (definition.defaultModel || ''),
      cwd,
      workspace: cwd,
    };
    const args = substituteArgs(templateArgs, values);
    if (promptMode === 'arg' && !hasPromptPlaceholder) args.push(prompt);

    const env = buildEnvironment(definition);
    const result = await runCapture(resolved.path, args, {
      timeoutMs: callTimeoutMs,
      cwd,
      env,
      stdin: promptMode === 'stdin' ? prompt : undefined,
    });

    if (result.spawnError) {
      if (result.spawnError.code === 'ENOENT') throw notInstalledError();
      throw new AgentError('unavailable', `${label} could not start: ${firstLine(result.spawnError.message, 160)}`);
    }
    if (result.timedOut) {
      throw new AgentError('timeout', `${label} timed out after ${formatDuration(callTimeoutMs)}.`);
    }

    const combined = `${result.stderr}\n${result.stdout}`;
    if (result.code !== 0) {
      const detail = firstLine(result.stderr || result.stdout, 160);
      if (/rate.?limit|too many requests|\b429\b|quota exceeded/i.test(combined)) {
        throw new AgentError('rate_limited', rateLimitMessage(label, detail));
      }
      if (/timed?\s*out|timeout/i.test(combined)) {
        throw new AgentError('timeout', `${label} reported a timeout${detail ? `: ${detail}` : '.'}`);
      }
      throw new AgentError(
        'unavailable',
        `${label} exited with code ${result.code}${detail ? `: ${detail}` : '.'}`,
      );
    }

    const output = definition.output && typeof definition.output === 'object' ? definition.output : {};
    let text;
    if (output.type === 'json') {
      let parsed;
      try {
        parsed = JSON.parse(result.stdout);
      } catch {
        throw new AgentError('invalid_output', `${label} returned invalid JSON.`);
      }
      let value = parsed;
      if (typeof output.jsonPath === 'string' && output.jsonPath) {
        for (const segment of output.jsonPath.split('.')) {
          value = value === null || value === undefined ? undefined : value[segment];
        }
      }
      if (value === undefined || value === null || value === '') {
        throw new AgentError('invalid_output', `${label} returned no value at ${output.jsonPath}.`);
      }
      text = typeof value === 'string' ? value.trim() : JSON.stringify(value);
    } else {
      text = result.stdout.trim();
    }

    if (!text) throw new AgentError('invalid_output', `${label} returned an empty response.`);

    return {
      provider: id,
      label,
      type: 'cli',
      model: wantsModel ? model.trim() : (definition.defaultModel || null),
      text,
      elapsedMs: Date.now() - started,
      usage: null,
    };
  }

  async function ask({ prompt, model }) {
    if (!definition.enabled) {
      throw new AgentError('unavailable', `${label} is disabled in providers.json.`);
    }
    if (pty) return askPty({ prompt, model });
    return askScripted({ prompt, model });
  }

  return {
    id,
    label,
    type: 'cli',
    definition,
    defaultModel: definition.defaultModel || null,
    supportsModelSelection: pty ? pty.supportsModel === true : !pty && (Array.isArray(definition.args) && definition.args.some((arg) => String(arg).includes('{model}'))),
    ask,
    healthCheck,
  };
}
