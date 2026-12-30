#!/usr/bin/env python3
"""Drive an interactive TUI CLI through a Windows PTY and return one JSON object.

Request JSON arrives on stdin; a single JSON result is written to stdout.
This driver is configured from providers.json (freebuff.pty) and is launched by
src/cli-adapter.js. Diagnostics go to stderr only.
"""

import glob
import json
import os
import platform
import re
import sys
import threading
import time
import traceback


POLL_INTERVAL = 0.15


def emit(payload):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") + b"\n"
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def self_test():
    try:
        import pyte  # noqa: F401
        import winpty  # noqa: F401
        emit({
            "ok": True,
            "python": platform.python_version(),
            "pywinpty": getattr(winpty, "__version__", "unknown"),
            "pyte": getattr(pyte, "__version__", "unknown"),
        })
    except Exception as exc:
        emit({
            "ok": False,
            "errorType": "unavailable",
            "message": f"PTY driver dependencies unavailable: {type(exc).__name__}: {exc}",
        })


def sanitize_prompt(prompt):
    text = str(prompt).replace("\r\n", "\n").replace("\r", "\n")
    cleaned = "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)
    return cleaned.strip()


def extract_ai_text(message):
    if not isinstance(message, dict):
        return ""
    parts = []
    blocks = message.get("blocks")
    if isinstance(blocks, list):
        for block in blocks:
            if not isinstance(block, dict):
                continue
            block_type = block.get("type")
            if block_type not in (None, "text"):
                continue
            text_type = str(block.get("textType") or block.get("text_type") or "").lower()
            if text_type in ("reasoning", "thinking", "thought") or block.get("thinkingId") or block.get("thinking_id"):
                continue
            content = block.get("content")
            if isinstance(content, str) and content:
                parts.append(content)
            elif isinstance(content, dict) and isinstance(content.get("text"), str):
                parts.append(content["text"])
            elif isinstance(block.get("text"), str) and block["text"]:
                parts.append(block["text"])
    if not parts:
        content = message.get("content")
        if isinstance(content, str) and content:
            parts.append(content)
    return "\n".join(parts).strip()


def is_ai_message(message):
    if not isinstance(message, dict):
        return False
    variant = str(message.get("variant") or "").lower()
    role = str(message.get("role") or "").lower()
    return variant in ("ai", "assistant", "error", "ai-error") or role == "assistant"


def read_chat_state(chat_root):
    pattern = os.path.join(chat_root, "*", "chat-messages.json")
    files = glob.glob(pattern)
    if not files:
        return None
    files.sort(key=lambda p: os.path.getmtime(p), reverse=True)
    path = files[0]
    try:
        stat = os.stat(path)
        raw = open(path, "r", encoding="utf-8").read()
        parsed = json.loads(raw)
    except (OSError, ValueError):
        return None

    messages = parsed if isinstance(parsed, list) else (
        parsed.get("messages") if isinstance(parsed, dict) else None
    )
    if not isinstance(messages, list):
        return None

    ai_messages = [m for m in messages if is_ai_message(m)]
    last_ai = ai_messages[-1] if ai_messages else None
    return {
        "path": path,
        "mtime": stat.st_mtime,
        "size": stat.st_size,
        "message_count": len(messages),
        "ai_count": len(ai_messages),
        "last_ai": last_ai,
        "last_ai_text": extract_ai_text(last_ai) if last_ai else "",
        "last_ai_complete": bool(last_ai and last_ai.get("isComplete") is True),
        "last_ai_is_error": bool(
            last_ai
            and (
                str(last_ai.get("variant") or "").lower() in ("error", "ai-error")
                or last_ai.get("error")
                or any(
                    isinstance(b, dict) and str(b.get("type") or "").lower() == "error"
                    for b in (last_ai.get("blocks") or [])
                )
            )
        ),
    }


RATE_LIMIT_STRONG = re.compile(
    r"^\s*(?:freebuff\s+)?(?:rate[\s-]*limit(?:ed|ing)?(?:\s+exceeded)?|too many requests|you(?:'ve| have)\s+(?:hit|reached)\s+(?:the|your)\s+[^.\n]{0,60}limit|out of (?:credits|hours)|usage limit)",
    re.IGNORECASE,
)
AUTH_NOTICE = re.compile(r"not signed in|sign in to continue|session (?:expired|ended)|log ?in required", re.IGNORECASE)


def classify_ai_notice(text, is_error_message):
    snippet = re.sub(r"\s+", " ", (text or "").strip())[:220]
    if not snippet:
        return None
    limited = bool(RATE_LIMIT_STRONG.search(snippet))
    if not limited and is_error_message and re.search(r"rate[\s-]*limit|too many requests|\b429\b|quota", snippet, re.IGNORECASE):
        limited = True
    if limited:
        return {
            "ok": False,
            "errorType": "rate_limited",
            "message": f"Freebuff rate-limited the request: {snippet}" if snippet else "Freebuff rate-limited the request.",
        }
    if is_error_message and AUTH_NOTICE.search(snippet):
        return {
            "ok": False,
            "errorType": "auth",
            "message": "Freebuff session is not signed in. Run: freebuff login",
        }
    if is_error_message:
        return {
            "ok": False,
            "errorType": "unavailable",
            "message": f"Freebuff reported an error: {snippet}",
        }
    return None


def run(req):
    try:
        from winpty import PtyProcess
        import pyte
    except Exception as exc:
        return {
            "ok": False,
            "errorType": "unavailable",
            "message": f"Freebuff PTY driver requires pywinpty and pyte ({type(exc).__name__}). Run: python -m pip install -r requirements.txt",
        }

    command = req.get("command")
    if not isinstance(command, str) or not command:
        return {"ok": False, "errorType": "bad_request", "message": "PTY driver request is missing command."}
    args = [str(a) for a in (req.get("args") or [])]
    cwd = req.get("cwd") or os.getcwd()
    prompt = sanitize_prompt(req.get("prompt") or "")
    if not prompt:
        return {"ok": False, "errorType": "bad_request", "message": "Cannot send an empty prompt to Freebuff."}

    timeout_s = max(1.0, int(req.get("timeoutMs") or 180000) / 1000.0)
    ready_timeout_s = max(1.0, int(req.get("readyTimeoutMs") or 30000) / 1000.0)
    cols = int(req.get("cols") or 130)
    rows = int(req.get("rows") or 45)
    paste_settle_s = max(0.0, int(req.get("pasteSettleMs") or 350) / 1000.0)
    config_dir = os.path.abspath(os.path.expanduser(req.get("configDir") or "~/.config/manicode"))
    project_name = req.get("projectName") or os.path.basename(cwd.rstrip("/\\"))
    chat_root = os.path.join(config_dir, "projects", project_name, "chats")
    markers = req.get("markers") or {}
    ready_markers = markers.get("ready") or ["Enter a coding task", "Add to the current task"]
    login_markers = markers.get("login") or ["Press ENTER to login", "Not signed in"]
    busy_markers = markers.get("busy") or ["thinking...", "Starting your model session", "Esc: back to draft"]
    idle_markers = markers.get("idle") or ["End session"]

    env = os.environ.copy()
    env.update({str(k): str(v) for k, v in (req.get("env") or {}).items()})
    env["TERM"] = env.get("TERM") or "xterm-256color"
    # Make the CLI and this driver agree on where session logs and credentials live.
    env["FREEBUFF_CONFIG_DIR"] = config_dir

    started = time.monotonic()
    try:
        pty = PtyProcess.spawn([command] + args, cwd=cwd, env=env, dimensions=(rows, cols))
    except Exception as exc:
        return {
            "ok": False,
            "errorType": "not_installed",
            "message": f"Could not start Freebuff CLI: {type(exc).__name__}: {str(exc)[:140]}",
        }

    screen = pyte.Screen(cols, rows)
    stream = pyte.ByteStream(screen)
    lock = threading.Lock()
    stop_event = threading.Event()
    state = {"eof": False, "last_data": time.monotonic()}

    def screen_text():
        with lock:
            return "\n".join(line.rstrip() for line in screen.display)

    def alive():
        try:
            return pty.isalive()
        except Exception:
            return False

    def reader():
        while not stop_event.is_set():
            try:
                data = pty.read(16384)
            except EOFError:
                break
            except Exception:
                break
            if data:
                if isinstance(data, str):
                    data = data.encode("utf-8", "replace")
                try:
                    with lock:
                        stream.feed(data)
                except Exception:
                    pass
                state["last_data"] = time.monotonic()
            else:
                time.sleep(0.02)
        state["eof"] = True

    thread = threading.Thread(target=reader, daemon=True)
    thread.start()

    def has_any(text, choices):
        return any(marker and marker in text for marker in choices)

    def screen_tail(limit=1200):
        text = screen_text()
        return text[-limit:]

    def close_pty():
        stop_event.set()
        try:
            pty.terminate(force=True)
        except Exception:
            pass
        # Wait briefly so the child releases cwd/file handles before cleanup.
        wait_deadline = time.monotonic() + 2.0
        while time.monotonic() < wait_deadline:
            try:
                if not pty.isalive():
                    break
            except Exception:
                break
            time.sleep(0.05)
        try:
            pty.close(force=True)
        except Exception:
            pass

    try:
        # 1. Wait for the TUI prompt to be ready.
        ready = False
        ready_deadline = time.monotonic() + ready_timeout_s
        while time.monotonic() < ready_deadline:
            text = screen_text()
            if has_any(text, login_markers):
                return {
                    "ok": False,
                    "errorType": "auth",
                    "message": "Freebuff CLI is not signed in. Run: freebuff login",
                }
            if has_any(text, ready_markers):
                ready = True
                break
            if state["eof"] and not alive():
                return {
                    "ok": False,
                    "errorType": "unavailable",
                    "message": "Freebuff CLI exited before reaching the prompt.",
                    "screen_tail": screen_tail(600),
                }
            time.sleep(POLL_INTERVAL)

        if not ready:
            return {
                "ok": False,
                "errorType": "timeout",
                "message": f"Freebuff CLI did not reach the prompt within {ready_timeout_s:.0f}s.",
                "screen_tail": screen_tail(600),
            }

        time.sleep(0.4)

        # 2. Paste the prompt in bracketed-paste mode (safe for multi-line text) and submit.
        try:
            pty.write("\x1b[200~" + prompt + "\x1b[201~")
            if paste_settle_s:
                time.sleep(paste_settle_s)
            pty.write("\r")
        except Exception as exc:
            return {
                "ok": False,
                "errorType": "unavailable",
                "message": f"Could not send the prompt to Freebuff: {type(exc).__name__}",
            }

        submitted = time.monotonic()
        deadline = submitted + timeout_s
        candidate_since = None
        candidate_state = None
        empty_complete_since = None

        def finish_success(text, chat_state):
            elapsed_ms = int((time.monotonic() - started) * 1000)
            return {
                "ok": True,
                "text": text,
                "elapsedMs": elapsed_ms,
                "chat_file": chat_state.get("path") if chat_state else None,
                "chat_message_count": chat_state.get("message_count") if chat_state else None,
            }

        # 3. Wait for a completed assistant message in the session log, coordinated
        #    with the TUI returning to its idle input state.
        while time.monotonic() < deadline:
            text = screen_text()
            if has_any(text, login_markers):
                return {
                    "ok": False,
                    "errorType": "auth",
                    "message": "Freebuff CLI is not signed in. Run: freebuff login",
                }

            chat_state = read_chat_state(chat_root)
            idle = has_any(text, idle_markers)
            busy = has_any(text, busy_markers)
            now = time.monotonic()

            if chat_state and chat_state.get("last_ai"):
                ai_text = chat_state.get("last_ai_text") or ""
                complete = chat_state.get("last_ai_complete")
                is_error_msg = chat_state.get("last_ai_is_error")
                # Some log versions omit isComplete; fall back to idle + text.
                if not complete and ai_text and idle:
                    complete = True

                if complete and ai_text:
                    notice = classify_ai_notice(ai_text, is_error_msg)
                    if notice:
                        return notice
                    candidate_key = (
                        chat_state.get("path"),
                        chat_state.get("message_count"),
                        chat_state.get("ai_count"),
                        chat_state.get("mtime"),
                    )
                    if candidate_state is None or candidate_state.get("_key") != candidate_key or candidate_since is None:
                        candidate_since = now
                    candidate_state = {**chat_state, "_key": candidate_key}
                    # Only return once the TUI is idle. If the idle marker is unavailable
                    # (older/newer CLI) but nothing indicates work in progress, accept a
                    # stable completed chat log after a short grace period.
                    if idle or (not busy and (now - candidate_since) >= 6.0):
                        # Re-read once in case another message was appended while settling.
                        fresh = read_chat_state(chat_root)
                        if fresh and fresh.get("last_ai_text") and fresh.get("last_ai_complete"):
                            notice = classify_ai_notice(fresh.get("last_ai_text") or "", bool(fresh.get("last_ai_is_error")))
                            if notice:
                                return notice
                            return finish_success(fresh.get("last_ai_text"), fresh)
                        return finish_success(ai_text, chat_state)
                elif complete and not ai_text:
                    # A completed message without text can be an intermediate tool step
                    # or an actual empty response. Give the UI/agent a short grace period.
                    if idle:
                        if empty_complete_since is None:
                            empty_complete_since = now
                        elif now - empty_complete_since >= 2.0:
                            return {
                                "ok": False,
                                "errorType": "invalid_output",
                                "message": "Freebuff returned an empty response.",
                                "screen_tail": screen_tail(600),
                            }
                    else:
                        empty_complete_since = None
                        candidate_since = None
                else:
                    candidate_since = None
                    empty_complete_since = None

            if state["eof"] and not alive():
                final_state = read_chat_state(chat_root)
                if final_state and final_state.get("last_ai_text") and final_state.get("last_ai_complete"):
                    notice = classify_ai_notice(final_state.get("last_ai_text") or "", bool(final_state.get("last_ai_is_error")))
                    if notice:
                        return notice
                    return finish_success(final_state.get("last_ai_text"), final_state)
                exit_code = None
                try:
                    exit_code = pty.exitstatus
                except Exception:
                    pass
                return {
                    "ok": False,
                    "errorType": "unavailable",
                    "message": f"Freebuff CLI exited before answering (exit code {exit_code if exit_code is not None else 'unknown'}).",
                    "screen_tail": screen_tail(600),
                }

            time.sleep(POLL_INTERVAL)

        # Timeout: one final chat-log check in case the response landed right at the edge.
        final_state = read_chat_state(chat_root)
        if final_state and final_state.get("last_ai_text") and final_state.get("last_ai_complete"):
            notice = classify_ai_notice(final_state.get("last_ai_text") or "", bool(final_state.get("last_ai_is_error")))
            if notice:
                return notice
            return finish_success(final_state.get("last_ai_text"), final_state)
        return {
            "ok": False,
            "errorType": "timeout",
            "message": f"Freebuff CLI timed out after {timeout_s:.0f}s.",
            "screen_tail": screen_tail(800),
        }
    finally:
        close_pty()


def main():
    if "--self-test" in sys.argv:
        self_test()
        return
    try:
        raw = sys.stdin.buffer.read().decode("utf-8", "replace")
        req = json.loads(raw)
        if not isinstance(req, dict):
            raise ValueError("request must be an object")
    except Exception:
        emit({"ok": False, "errorType": "bad_request", "message": "PTY driver received an invalid JSON request."})
        return

    try:
        result = run(req)
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        result = {
            "ok": False,
            "errorType": "unavailable",
            "message": f"Freebuff PTY driver error: {type(exc).__name__}: {str(exc)[:160]}",
        }
    emit(result)


if __name__ == "__main__":
    main()
