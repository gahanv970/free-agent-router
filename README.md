# free-agent-router

Local `stdio` MCP server that routes prompts across free LLM backends using a single config file, `providers.json`.

Backends shipped in the default registry:

| id | type | label | default model |
| --- | --- | --- | --- |
| `openrouter` | `http` | OpenRouter | `nvidia/nemotron-3.5-lightning:free` |
| `freellmapi` | `http` | Free LLM API (`127.0.0.1:31415`) | `auto` |
| `freebuff` | `cli` | Freebuff CLI (PTY-driven) | active CLI model |

Adding a backend is one JSON object in `providers.json`; no server code changes are needed.

## Requirements

- Node.js 22.5+ (built-in `fetch`, `node:sqlite`; zero npm dependencies)
- Python 3 with `pywinpty` and `pyte` for the Freebuff CLI PTY driver
  (`python -m pip install -r requirements.txt`)
- Freebuff CLI installed and signed in (`freebuff login`)
- Free LLM API running locally on `127.0.0.1:31415`
- OpenRouter API key via `OPENROUTER_API_KEY` or the local OpenCode credential DB

## Files

```
providers.json                 backend registry (the only place backends are defined)
src/server.js                  MCP stdio JSON-RPC server
src/registry.js                builds adapters from providers.json
src/tools.js                   list_backends, ask_backend, ask_with_fallback
src/http-adapter.js            HTTP chat-completions adapter + /models health check
src/cli-adapter.js             CLI adapter (stdin/arg prompts, JSON output, PTY bridge, timeouts)
src/auth.js                    env-first token resolution + read-only SQLite discovery
src/config.js                  config loading, validation, path expansion
src/errors.js                  typed short errors
src/log.js                     stderr-only logger
drivers/freebuff_pty_driver.py PTY/screen driver for the Freebuff TUI
scripts/mcp_call.mjs           small stdio MCP client for smoke tests
test/router.test.mjs           node:test suite with mock HTTP server and mock CLIs
```

## MCP tools

The server exposes exactly three tools.

### `list_backends()`

Returns every configured backend and its live state: `installed` and `reachable` flags, status (`ready`, `not_installed`, `needs_auth`, `timeout`, `unreachable`, `rate_limited`, `disabled`, ...), version, auth source, model counts, or a short error.

### `ask_backend(prompt, provider, model=null)`

Sends `prompt` to one configured backend. `model` is optional; omit it or pass `null` for the backend's default model. Freebuff uses the CLI's active model and rejects an explicit `model` with `unsupported`.

### `ask_with_fallback(prompt, order=[...])`

Tries backends in `order` (default: `fallbackOrder` in `providers.json` = `openrouter`, `freellmapi`, `freebuff`) and returns the first answer with the attempt trail:

```
answered_by: freellmapi
model: openai/gpt-oss-20b
attempts: openrouter [unavailable] -> freellmapi [ok]
elapsed: 432ms

OK
```

Fallback-eligible error types (`defaults.fallbackOn`): `timeout`, `rate_limited`, `unavailable`, `not_installed`, `auth`, `invalid_output`. Non-fallback errors stop the chain: `bad_request`, `unsupported`.

## Setup

```powershell
git clone https://github.com/gahanv970/free-agent-router.git
cd free-agent-router
python -m pip install -r requirements.txt
```

No `npm install` step is required (zero npm dependencies).

### 1. OpenRouter (`openrouter`)

Supply the API key through the environment first:

```powershell
$env:OPENROUTER_API_KEY = "your-openrouter-key"
```

If the environment variable is unset, the server falls back to read-only SQLite discovery from the local OpenCode credential database (`~/.local/share/opencode/opencode.db`, `credential` table, `integration_id = 'openrouter'`, active row). Keys are never written into server code or `providers.json`.

### 2. Free LLM API (`freellmapi`)

Start the Free LLM API app listening on `http://127.0.0.1:31415/v1`. Supply its key via the environment:

```powershell
$env:FREELLMAPI_API_KEY = "your-free-llm-api-key"
```

If unset, the server falls back to read-only SQLite discovery from `%APPDATA%/FreeLLMAPI/freeapi.db` (`settings.unified_api_key`). Custom endpoints can also be configured directly in `providers.json`.

### 3. Freebuff CLI (`freebuff`)

```powershell
npm install -g freebuff
freebuff login
freebuff doctor
```

The CLI has no headless/print mode, so `drivers/freebuff_pty_driver.py` drives its TUI through a Windows PTY (`pywinpty` + `pyte`):

- Each call gets a unique scratch workspace under `~/.free-agent-router/freebuff-workspaces`.
- The driver waits for the TUI prompt, pastes the prompt in bracketed-paste mode (multi-line safe), submits with `\r`, and extracts the completed assistant text block from the CLI's own `chat-messages.json` (reasoning blocks are excluded).
- The PTY process is terminated and the scratch workspace plus the per-run chat project folder are removed after every call.
- `python -m pip install -r requirements.txt` installs `pywinpty` and `pyte`; `npm run driver:check` verifies the driver imports.

### Configuration reference

Set `FREE_AGENT_ROUTER_CONFIG=/path/to/providers.json` to load a different registry. Relative paths inside the config resolve against the config file's directory; `~`, `${VAR}` and `%VAR%` are expanded.

Top level:

```jsonc
{
  "defaults": {
    "timeoutMs": 60000,
    "healthTimeoutMs": 8000,
    "fallbackOn": ["timeout", "rate_limited", "unavailable", "not_installed", "auth", "invalid_output"]
  },
  "fallbackOrder": ["openrouter", "freellmapi", "freebuff"],
  "providers": { /* id -> definition */ }
}
```

#### HTTP backend (`type: "http"`)

```json
{
  "myapi": {
    "type": "http",
    "label": "My API",
    "baseUrl": "https://example.com/v1",
    "chatPath": "chat/completions",
    "modelsPath": "models",
    "defaultModel": "some-free-model",
    "maxTokens": 1024,
    "temperature": 0.2,
    "timeoutMs": 60000,
    "headers": { "X-Title": "free-agent-router" },
    "auth": {
      "type": "bearer",
      "env": "MYAPI_API_KEY",
      "required": true,
      "discovery": [
        {
          "type": "sqlite",
          "database": "~/.local/share/opencode/opencode.db",
          "query": "SELECT value FROM credential WHERE integration_id = ? AND active = 1 ORDER BY time_updated DESC LIMIT 1",
          "params": ["myapi"],
          "valuePath": "key"
        }
      ]
    }
  }
}
```

- Tokens resolve from `auth.env` first, then each `discovery` entry (read-only SQLite).
- `modelsPath: false` skips the `/models` health probe and reports readiness from auth only.
- Health reports `models.total`, `models.free` (zero prompt/completion pricing), and `models.available` when the endpoint exposes an `available` boolean.

#### CLI backend (`type: "cli"`)

Scripted CLI (prompt over stdin or as an argument):

```json
{
  "mycli": {
    "type": "cli",
    "label": "My CLI",
    "command": "mycli",
    "commandFallbacks": ["~/.local/bin/mycli.exe"],
    "versionArgs": ["--version"],
    "versionRegex": "(\\d+\\.\\d+\\.\\d+)",
    "args": ["--model", "{model}", "--prompt", "{prompt}"],
    "promptMode": "arg",
    "defaultModel": "free",
    "timeoutMs": 120000,
    "output": { "type": "json", "jsonPath": "result.text" },
    "installHint": "npm install -g mycli",
    "authCheck": {
      "type": "json-file",
      "path": "~/.config/mycli/credentials.json",
      "profile": "default",
      "tokenFields": ["authToken"],
      "markerFields": ["tokenStore"]
    }
  }
}
```

- `args` placeholders: `{model}`, `{prompt}`, `{cwd}`, `{workspace}`. Without `{prompt}` (or with `promptMode: "stdin"`), the prompt is written to stdin.
- `output.type: "json"` extracts `output.jsonPath` from stdout; otherwise stdout is the answer.
- Commands that exit non-zero with rate-limit/quota text map to `rate_limited`; timeouts killed by the adapter map to `timeout`.
- Missing binary maps to `not_installed` with the optional `installHint`.

Interactive TUI CLI (the `pty` block, used by `freebuff`):

```json
{
  "freebuff": {
    "type": "cli",
    "label": "Freebuff CLI",
    "command": "freebuff",
    "commandFallbacks": ["~/.config/manicode/freebuff.exe"],
    "versionArgs": ["--version"],
    "versionRegex": "(\\d+\\.\\d+\\.\\d+)",
    "timeoutMs": 180000,
    "authCheck": {
      "type": "json-file",
      "path": "~/.config/manicode/credentials.json",
      "profile": "default",
      "tokenFields": ["authToken"],
      "markerFields": ["tokenStore"]
    },
    "pty": {
      "python": "python",
      "driver": "drivers/freebuff_pty_driver.py",
      "configDir": "~/.config/manicode",
      "workspaceRoot": "~/.free-agent-router/freebuff-workspaces",
      "readyTimeoutMs": 30000,
      "pasteSettleMs": 350,
      "cols": 130,
      "rows": 45,
      "args": ["--cwd", "{workspace}", "--trust-agents"],
      "env": { "TERM": "xterm-256color" },
      "markers": {
        "ready": ["Enter a coding task", "Add to the current task"],
        "login": ["Press ENTER to login", "Not signed in", "Run `freebuff login`"],
        "busy": ["thinking...", "Starting your model session", "Esc: back to draft"],
        "idle": ["End session"]
      }
    }
  }
}
```

### Register with Claude Code

From the repository root:

```powershell
claude mcp add --scope user free-agent-router -- node "$PWD\src\server.js"
claude mcp get free-agent-router
claude mcp list
```

The server resolves `providers.json` relative to its own script path, so it works from any Claude Code working directory. Use `--scope project` instead of `--scope user` to enable it for a single project.

## Quick test

From the repository root:

```powershell
# all three backends should show READY
node scripts/mcp_call.mjs list_backends

# exact tool list (must be list_backends, ask_backend, ask_with_fallback)
node scripts/mcp_call.mjs tools/list

# single backends
node scripts/mcp_call.mjs ask_backend "prompt=Reply with exactly: OK" provider=openrouter
node scripts/mcp_call.mjs ask_backend "prompt=Reply with exactly: OK" provider=freellmapi
node scripts/mcp_call.mjs ask_backend "prompt=Reply with exactly: OK" provider=freebuff

# fallback (default order: openrouter -> freellmapi -> freebuff)
node scripts/mcp_call.mjs ask_with_fallback "prompt=Reply with exactly: OK"
node scripts/mcp_call.mjs ask_with_fallback "prompt=Reply with exactly: OK" order=freellmapi,openrouter

# mock-backed unit + stdio MCP test suite
npm test
```

`scripts/mcp_call.mjs` accepts `key=value` arguments, raw JSON, `@file.json`, or `-` for stdin; `order=a,b,c` is split on commas. A multi-line prompt in PowerShell:

```powershell
$p = "Answer with exactly two short lines:`nline one: alpha`nline two: beta"
node scripts/mcp_call.mjs ask_backend "prompt=$p" provider=freebuff
```

## Behavior guarantees

- **stdout is reserved** for newline-delimited MCP JSON-RPC frames. All logs and diagnostics go to stderr (`FREE_AGENT_ROUTER_LOG_LEVEL=debug|info|warn|error|silent`).
- **No secrets in code, config, logs, or errors.** Tokens are read at call time from env or read-only SQLite and attached only to outbound request headers.
- **Short errors.** HTTP 429 -> `rate_limited` ("... rate-limited the request (HTTP 429). Try again shortly or use ask_with_fallback."), timeouts -> `timeout` ("... timed out after 60s."), missing CLI -> `not_installed` ("... CLI binary not found. Install it (...) or update providers.json.").
- **Process cleanup.** CLI timeouts kill the process tree (`taskkill /T /F` on Windows); the Freebuff PTY is terminated and its scratch directories removed with retries.

## Troubleshooting

- `freebuff` shows `NEEDS_AUTH` or `auth` errors: run `freebuff login`, then `freebuff doctor`.
- `freebuff` shows `DRIVER_MISSING`: `python -m pip install -r requirements.txt`; check `npm run driver:check`.
- `freellmapi` shows `UNREACHABLE`: start the Free LLM API app; its key is read from `%APPDATA%/FreeLLMAPI/freeapi.db` (`settings.unified_api_key`) or `FREELLMAPI_API_KEY`.
- `openrouter` shows `NEEDS_AUTH`: set `OPENROUTER_API_KEY` or sign in to OpenCode so `credential` in `opencode.db` has the `openrouter` row.
- Freebuff per-call `model` is not supported by the CLI; an explicit `model` returns `unsupported` instead of silently ignoring it.
