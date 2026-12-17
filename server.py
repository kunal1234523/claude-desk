#!/usr/bin/env python3
"""claude-desk: a local web UI for Claude Code.

It drives your own installed `claude` CLI through the Claude Agent SDK, so every
tool runs on this machine with your login, settings, CLAUDE.md, skills and MCP
servers. Laptop-only: binds 127.0.0.1 and needs the token the launcher passes.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import dataclasses
import difflib
import json
import mimetypes
import os
import re
import secrets
import shutil
import sys
import time
import uuid
from pathlib import Path

import uvicorn
from starlette.applications import Starlette
from starlette.requests import HTTPConnection, Request
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from starlette.routing import Mount, Route, WebSocketRoute
from starlette.staticfiles import StaticFiles
from starlette.websockets import WebSocket, WebSocketDisconnect

import claude_agent_sdk as sdk
from claude_agent_sdk import (
    ClaudeAgentOptions,
    ClaudeSDKClient,
    HookMatcher,
    PermissionResultAllow,
    PermissionResultDeny,
)

HERE = Path(__file__).resolve().parent
HOME = Path.home()
CLAUDE = HOME / ".claude"
CFG = Path(os.environ.get("XDG_CONFIG_HOME", HOME / ".config")) / "claude-desk"
DATA = Path(os.environ.get("XDG_DATA_HOME", HOME / ".local/share")) / "claude-desk"
TMPROOT = Path(f"/tmp/claude-{os.getuid()}")
SCRATCH_RE = re.compile(r"/tmp/claude-\d+/s/\d+/scratchpad")
TMPFILE_RE = re.compile(r"\.tmp\.\d+\.[0-9a-f]+$")
EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
MAX_TEXT = 2_000_000          # biggest file we show as text
MAX_EVENT_TEXT = 150_000      # biggest tool output we keep per event
PORT = 7830

CFG.mkdir(parents=True, exist_ok=True)
CFG.chmod(0o700)
(CFG / "login").mkdir(mode=0o700, exist_ok=True)
DATA.mkdir(parents=True, exist_ok=True)
(DATA / "backups").mkdir(exist_ok=True)
(DATA / "trash").mkdir(exist_ok=True)


# ---------------------------------------------------------------- helpers
def token() -> str:
    f = CFG / "token"
    if not f.exists():
        f.write_text(secrets.token_urlsafe(24))
        f.chmod(0o600)
    return f.read_text().strip()


TOKEN = token()


def jload(p: Path, default):
    try:
        return json.loads(p.read_text())
    except Exception:
        return default


def jsave(p: Path, v) -> None:
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(v, indent=2))
    tmp.replace(p)


def read_text(p: str | Path | None) -> str | None:
    """File text, or None when missing, binary or too big."""
    if not p:
        return None
    try:
        p = Path(p)
        if not p.is_file() or p.stat().st_size > MAX_TEXT:
            return None
        b = p.read_bytes()
        if b"\0" in b[:8192]:
            return None
        return b.decode("utf-8", "replace")
    except Exception:
        return None


def udiff(a: str | None, b: str | None, name: str = "") -> dict:
    a_lines = (a or "").splitlines(keepends=True)
    b_lines = (b or "").splitlines(keepends=True)
    d = list(difflib.unified_diff(a_lines, b_lines, "a/" + name, "b/" + name, n=3))
    add = sum(1 for l in d if l.startswith("+") and not l.startswith("+++"))
    rem = sum(1 for l in d if l.startswith("-") and not l.startswith("---"))
    text = "".join(l if l.endswith("\n") else l + "\n" for l in d)
    if len(text) > MAX_EVENT_TEXT:
        text = text[:MAX_EVENT_TEXT] + "\n… (diff cut, too long)\n"
    return {"diff": text, "add": add, "rem": rem, "created": a is None and b is not None,
            "deleted": a is not None and b is None}


def preview_edit(tool: str, inp: dict) -> dict | None:
    """What an Edit/Write/MultiEdit would do, as a diff, before it runs."""
    try:
        path = inp.get("file_path") or inp.get("notebook_path")
        if not path or tool not in ("Edit", "Write", "MultiEdit"):
            return None
        cur = read_text(path)
        if tool == "Write":
            new = inp.get("content", "")
        else:
            new = cur or ""
            edits = inp.get("edits") if tool == "MultiEdit" else [inp]
            for e in edits or []:
                old, rep = e.get("old_string", ""), e.get("new_string", "")
                if old and old in new:
                    new = new.replace(old, rep) if e.get("replace_all") else new.replace(old, rep, 1)
                elif not old and cur is None:
                    new = rep
        return {"path": path, **udiff(cur, new, Path(path).name)}
    except Exception:
        return None


def clip(s, n=MAX_EVENT_TEXT):
    if isinstance(s, str) and len(s) > n:
        return s[:n] + f"\n… ({len(s) - n:,} more characters cut)"
    return s


def plain(v):
    """Dataclasses and other SDK objects to JSON-safe values."""
    if dataclasses.is_dataclass(v) and not isinstance(v, type):
        return {f.name: plain(getattr(v, f.name)) for f in dataclasses.fields(v)}
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    if isinstance(v, (str, int, float, bool)) or v is None:
        return v
    return str(v)


def block_json(b) -> dict:
    n = type(b).__name__
    if n == "TextBlock":
        return {"type": "text", "text": b.text}
    if n == "ThinkingBlock":
        return {"type": "thinking", "text": b.thinking}
    if n == "ToolUseBlock":
        return {"type": "tool_use", "id": b.id, "name": b.name, "input": b.input}
    if n == "ToolResultBlock":
        return {"type": "tool_result", "tool_use_id": b.tool_use_id, "content": clip_content(b.content), "is_error": b.is_error}
    d = plain(b)
    d["type"] = d.get("type") or n
    return d


def clip_content(c):
    if isinstance(c, str):
        return clip(c)
    if isinstance(c, list):
        out = []
        for x in c:
            if isinstance(x, dict) and x.get("type") == "text":
                out.append({"type": "text", "text": clip(x.get("text", ""))})
            elif isinstance(x, dict) and x.get("type") == "image":
                out.append({"type": "image", "source": x.get("source")})
            else:
                out.append(x)
        return out
    return c


def slug_for(cwd: str) -> str:
    return re.sub(r"[^A-Za-z0-9]", "-", cwd)


def session_file(sid: str) -> Path | None:
    if not re.fullmatch(r"[0-9a-f-]{36}", sid or ""):
        return None
    for p in (CLAUDE / "projects").glob(f"*/{sid}.jsonl"):
        return p
    return None


def find_scratch(text: str) -> str | None:
    m = SCRATCH_RE.search(text or "")
    return m.group(0) if m else None


# ---------------------------------------------------------------- live runs
RUNS: dict[str, "Run"] = {}


class Run:
    """One live Claude Code session driven from the UI."""

    def __init__(self, cfg: dict):
        self.id = uuid.uuid4().hex[:10]
        self.cwd = str(Path(cfg.get("cwd") or HOME).expanduser())
        self.cfg = cfg
        self.model = cfg.get("model") or None
        self.mode = cfg.get("mode") or None
        self.effort = cfg.get("effort") or None
        self.session_id: str | None = cfg.get("resume") if not cfg.get("fork") else None
        self.title = cfg.get("title") or ""
        self.events: list[dict] = []
        self.seq = 0
        self.subs: set[asyncio.Queue] = set()
        self.client: ClaudeSDKClient | None = None
        self.state = "starting"
        self.pending: dict[str, tuple[asyncio.Future, dict]] = {}
        self.before: dict[str, tuple[str, str | None]] = {}
        self.changes: dict[str, dict] = {}
        self.scratch: str | None = None
        self.scratch_sure = False
        self.cost = 0.0
        self.created = time.time()
        self.last = time.time()
        self.init: dict = {}
        self.rate: dict = {}
        self.context: dict | None = None
        self.task: asyncio.Task | None = None
        self.error = ""
        self.stderr: list[str] = []
        self.quiet = 0  # local slash commands we sent ourselves (e.g. /effort): show as a note, not a reply

    # -- events
    def emit(self, type_: str, keep: bool = True, **d) -> dict:
        self.seq += 1
        ev = {"seq": self.seq, "type": type_, "t": time.time(), **d}
        if keep:
            self.events.append(ev)
        self.last = time.time()
        for q in list(self.subs):
            q.put_nowait(ev)
        return ev

    def set_state(self, s: str):
        if s != self.state:
            self.state = s
            self.emit("state", keep=False, state=s)
            broadcast_runs()

    def summary(self) -> dict:
        return {"id": self.id, "cwd": self.cwd, "session_id": self.session_id, "state": self.state,
                "title": self.title, "model": self.model or self.init.get("model"), "mode": self.mode,
                "effort": self.effort, "cost": round(self.cost, 4), "created": self.created,
                "last": self.last, "scratch": self.scratch, "scratch_sure": self.scratch_sure,
                "tasks_dir": self.tasks_dir(), "pending": len(self.pending), "error": self.error,
                "changes": len(self.changes), "context": self.context, "rate": self.rate}

    def tasks_dir(self) -> str | None:
        if not self.session_id:
            return None
        return str(TMPROOT / slug_for(self.cwd) / self.session_id / "tasks")

    # -- start / stop
    def options(self) -> ClaudeAgentOptions:
        preset = self.cfg.get("prompt") or {}
        if preset.get("replace") and preset.get("text"):
            system_prompt = {"type": "custom", "prompt": preset["text"]}
        else:
            system_prompt = {"type": "preset", "preset": "claude_code"}
            if preset.get("text"):
                system_prompt["append"] = preset["text"]
        hooks = {
            "PreToolUse": [HookMatcher(matcher="Edit|Write|MultiEdit|NotebookEdit", hooks=[self.pre_hook])],
            "PostToolUse": [HookMatcher(matcher="Edit|Write|MultiEdit|NotebookEdit", hooks=[self.post_hook])],
        }
        o = ClaudeAgentOptions(
            cwd=self.cwd,
            cli_path=shutil.which("claude"),
            model=self.model,
            permission_mode=self.mode,
            can_use_tool=self.can_use,
            hooks=hooks,
            include_partial_messages=True,
            setting_sources=["user", "project", "local"],
            system_prompt=system_prompt,
            resume=self.cfg.get("resume") or None,
            fork_session=bool(self.cfg.get("fork")),
            enable_file_checkpointing=True,
            stderr=self.on_stderr,
        )
        if self.effort:
            o.effort = self.effort
        if self.cfg.get("thinking", True):
            o.thinking = {"type": "adaptive", "display": "summarized"}
        if self.cfg.get("add_dirs"):
            o.add_dirs = list(self.cfg["add_dirs"])
        return o

    def on_stderr(self, line: str):
        self.stderr = (self.stderr + [line])[-60:]

    async def start(self):
        before = set(p.name for p in (TMPROOT / "s").glob("*")) if (TMPROOT / "s").exists() else set()
        self.scratch_before = before
        self.client = ClaudeSDKClient(self.options())
        try:
            await self.client.connect()
        except Exception as e:  # noqa: BLE001
            self.error = f"Claude Code did not start: {e}"
            self.emit("error", text=self.error + ("\n" + "\n".join(self.stderr[-10:]) if self.stderr else ""))
            self.set_state("dead")
            return
        self.set_state("idle")
        self.task = asyncio.create_task(self.reader())

    async def stop(self):
        for fut, _ in self.pending.values():
            if not fut.done():
                fut.set_result({"behavior": "deny", "message": "Session closed.", "interrupt": True})
        if self.client:
            try:
                await self.client.disconnect()
            except Exception:
                pass
        if self.task:
            self.task.cancel()
        self.set_state("closed")

    async def send(self, text: str, images: list[dict] | None = None) -> str:
        if not self.client:
            raise RuntimeError("not connected")
        mid = str(uuid.uuid4())
        if images:
            content = [{"type": "image", "source": {"type": "base64", "media_type": i["media_type"], "data": i["data"]}}
                       for i in images]
            if text:
                content.append({"type": "text", "text": text})
        else:
            content = text
        msg = {"type": "user", "uuid": mid, "message": {"role": "user", "content": content},
               "parent_tool_use_id": None, "session_id": self.session_id or "default"}

        async def one():
            yield msg

        if not self.title and not (text or "").lstrip().startswith("/"):
            self.title = (text or "image").strip().splitlines()[0][:80]
        self.emit("user", text=text, images=[{"media_type": i["media_type"], "data": i["data"]} for i in images or []],
                  uuid=mid)
        self.set_state("running")
        await self.client.query(one())
        return mid

    # -- permissions
    async def can_use(self, tool: str, inp: dict, ctx) -> PermissionResultAllow | PermissionResultDeny:
        rid = uuid.uuid4().hex[:10]
        fut = asyncio.get_running_loop().create_future()
        info = {"id": rid, "tool": tool, "input": inp, "title": getattr(ctx, "title", None),
                "description": getattr(ctx, "description", None), "reason": getattr(ctx, "decision_reason", None),
                "blocked": getattr(ctx, "blocked_path", None), "tool_use_id": getattr(ctx, "tool_use_id", None),
                "agent_id": getattr(ctx, "agent_id", None),
                "suggestions": [s.to_dict() if hasattr(s, "to_dict") else plain(s) for s in (ctx.suggestions or [])],
                "preview": preview_edit(tool, inp)}
        self.pending[rid] = (fut, info)
        self.emit("perm", **info)
        prev = self.state
        self.set_state("waiting")
        broadcast_runs()
        try:
            ans = await fut
        finally:
            self.pending.pop(rid, None)
            if self.state == "waiting" and not self.pending:
                self.set_state("running" if prev in ("running", "waiting") else prev)
            broadcast_runs()
        self.emit("perm_done", id=rid, behavior=ans.get("behavior"), always=bool(ans.get("always")),
                  message=ans.get("message", ""))
        if ans.get("behavior") == "allow":
            upd = list(ctx.suggestions or []) if ans.get("always") else None
            return PermissionResultAllow(updated_input=ans.get("input") or None, updated_permissions=upd or None)
        return PermissionResultDeny(message=ans.get("message") or "The user said no to this in claude-desk.",
                                    interrupt=bool(ans.get("interrupt")))

    def answer(self, rid: str, ans: dict) -> bool:
        p = self.pending.get(rid)
        if not p or p[0].done():
            return False
        p[0].set_result(ans)
        return True

    # -- file change tracking
    async def pre_hook(self, inp, tool_use_id, ctx):
        ti = inp.get("tool_input") or {}
        path = ti.get("file_path") or ti.get("notebook_path")
        if path and tool_use_id:
            self.before[tool_use_id] = (path, read_text(path))
        return {}

    async def post_hook(self, inp, tool_use_id, ctx):
        ti = inp.get("tool_input") or {}
        path, before = self.before.pop(tool_use_id or "", (ti.get("file_path") or ti.get("notebook_path"), None))
        if not path:
            return {}
        after = read_text(path)
        ch = self.changes.get(path)
        if ch is None:
            ch = self.changes[path] = {"path": path, "orig": before, "n": 0, "first": time.time()}
        ch["n"] += 1
        ch["cur"] = after
        ch["last"] = time.time()
        d = udiff(before, after, Path(path).name)
        self.emit("change", path=path, tool=inp.get("tool_name"), tool_use_id=tool_use_id, **d)
        broadcast_runs()
        return {}

    # -- reading the stream
    async def reader(self):
        try:
            async for m in self.client.receive_messages():
                try:
                    self.handle(m)
                except Exception as e:  # noqa: BLE001
                    self.emit("error", text=f"claude-desk could not show a message ({type(m).__name__}): {e}")
        except asyncio.CancelledError:
            return
        except Exception as e:  # noqa: BLE001
            self.error = f"Claude Code stopped: {e}"
            tail = "\n".join(self.stderr[-12:])
            self.emit("error", text=self.error + ("\n\n" + tail if tail else ""))
        self.set_state("dead" if self.state != "closed" else "closed")

    def note_scratch(self, text: str):
        if self.scratch_sure:
            return
        p = find_scratch(text)
        if p and not self.cwd.startswith(p):
            self.scratch, self.scratch_sure = p, True
            self.emit("scratch", path=p, sure=True)
            broadcast_runs()

    def guess_scratch(self):
        if self.scratch or not (TMPROOT / "s").exists():
            return
        new = [p for p in (TMPROOT / "s").glob("*") if p.name not in self.scratch_before]
        if len(new) == 1 and (new[0] / "scratchpad").exists():
            self.scratch, self.scratch_sure = str(new[0] / "scratchpad"), False
            self.emit("scratch", path=self.scratch, sure=False)

    def handle(self, m):
        n = type(m).__name__
        if n == "StreamEvent":
            ev = m.event or {}
            et = ev.get("type")
            if et == "content_block_delta":
                dl = ev.get("delta") or {}
                if dl.get("type") == "text_delta":
                    self.emit("delta", keep=False, kind="text", index=ev.get("index"), text=dl.get("text", ""),
                              parent=m.parent_tool_use_id)
                elif dl.get("type") == "thinking_delta":
                    self.emit("delta", keep=False, kind="thinking", index=ev.get("index"),
                              text=dl.get("thinking", ""), parent=m.parent_tool_use_id)
                elif dl.get("type") == "input_json_delta":
                    self.emit("delta", keep=False, kind="tool_input", index=ev.get("index"),
                              text=dl.get("partial_json", ""), parent=m.parent_tool_use_id)
            elif et == "message_start":
                self.emit("delta", keep=False, kind="start", parent=m.parent_tool_use_id)
            return
        if n == "AssistantMessage" and self.quiet and m.model == "<synthetic>":
            txt = " ".join(b.text for b in m.content if type(b).__name__ == "TextBlock")
            self.emit("system", subtype="note", data={"text": txt})
            return
        if n == "AssistantMessage":
            blocks = [block_json(b) for b in m.content]
            for b in blocks:
                if b["type"] == "tool_use":
                    self.note_scratch(json.dumps(b["input"]))
            self.emit("assistant", blocks=blocks, parent=m.parent_tool_use_id, model=m.model,
                      mid=m.message_id, error=m.error, usage=m.usage)
            if m.session_id and not self.session_id:
                self.session_id = m.session_id
            return
        if n == "UserMessage":
            if isinstance(m.content, list):
                for b in m.content:
                    bj = block_json(b)
                    if bj["type"] == "tool_result":
                        extra = m.tool_use_result if isinstance(m.tool_use_result, dict) else None
                        if extra:
                            extra = {k: clip(v, 20000) if isinstance(v, str) else v for k, v in extra.items()
                                     if k not in ("originalFile", "file")}
                        self.note_scratch(json.dumps(bj["content"])[:20000])
                        self.emit("tool_result", parent=m.parent_tool_use_id, extra=plain(extra), **bj)
                    elif bj["type"] == "text" and getattr(m, "origin", None):
                        self.emit("note", text=bj["text"], origin=plain(m.origin))
            elif isinstance(m.content, str) and getattr(m, "origin", None):
                self.emit("note", text=m.content, origin=plain(m.origin))
            return
        if n == "ResultMessage" and self.quiet:
            self.quiet -= 1
            self.set_state("idle")
            broadcast_runs()
            return
        if n == "ResultMessage":
            self.cost = m.total_cost_usd or self.cost
            self.session_id = m.session_id or self.session_id
            self.emit("result", subtype=m.subtype, is_error=m.is_error, cost=m.total_cost_usd,
                      duration_ms=m.duration_ms, turns=m.num_turns, usage=plain(m.usage),
                      errors=m.errors, reason=m.terminal_reason, text=m.result if m.is_error else None,
                      denials=plain(m.permission_denials))
            self.set_state("idle")
            asyncio.create_task(self.refresh_context())
            broadcast_runs()
            return
        if n == "RateLimitEvent":
            self.rate = plain(m.rate_limit_info.raw if hasattr(m.rate_limit_info, "raw") else m.rate_limit_info)
            return
        if n in ("SystemMessage",) or isinstance(m, sdk.SystemMessage):
            st, data = m.subtype, m.data or {}
            if st == "init":
                self.init = {k: data.get(k) for k in ("model", "tools", "skills", "slash_commands", "agents",
                                                      "permissionMode", "claude_code_version", "mcp_servers",
                                                      "plugins", "memory_paths", "cwd", "output_style")}
                self.session_id = data.get("session_id") or self.session_id
                if data.get("permissionMode"):
                    self.mode = data["permissionMode"]
                self.emit("init", **self.init, session_id=self.session_id)
                self.guess_scratch()
                broadcast_runs()
            elif st in ("thinking_tokens",):
                return
            elif st == "status":
                self.emit("status", keep=False, status=data.get("status"))
            else:
                small = {k: v for k, v in data.items() if k not in ("uuid", "session_id")}
                self.emit("system", subtype=st, data=plain(small))
            return
        self.emit("system", subtype=n, data=plain(m))

    async def refresh_context(self):
        try:
            c = await self.client.get_context_usage()
            c = plain(c)
            self.context = {k: c.get(k) for k in ("totalTokens", "maxTokens", "percentage", "model") if k in c}
            if not self.context:
                self.context = {k: v for k, v in c.items() if not isinstance(v, (list, dict))}
            self.emit("context", keep=False, **self.context)
            broadcast_runs()
        except Exception:
            pass


# ---------------------------------------------------------------- global socket
SOCKETS: set[WebSocket] = set()


def broadcast_runs():
    payload = {"type": "runs", "runs": [r.summary() for r in RUNS.values()]}
    for ws in list(SOCKETS):
        asyncio.create_task(_safe_send(ws, payload))


async def _safe_send(ws: WebSocket, payload: dict):
    try:
        await ws.send_json(payload)
    except Exception:
        SOCKETS.discard(ws)


# ---------------------------------------------------------------- file watching
class Watch:
    def __init__(self, root: str):
        self.root = root
        self.subs: set[asyncio.Queue] = set()
        self.task = asyncio.create_task(self.loop())

    async def loop(self):
        from watchfiles import DefaultFilter, awatch

        flt = DefaultFilter(ignore_dirs=(*DefaultFilter.ignore_dirs, "node_modules", ".venv", "dist", "build", ".cache"))
        try:
            async for changes in awatch(self.root, watch_filter=flt, recursive=True, step=150,
                                        rust_timeout=0, yield_on_timeout=False, force_polling=False):
                ch = [[c[0].name, c[1]] for c in list(changes)[:400] if not TMPFILE_RE.search(c[1])]
                if not ch:
                    continue
                for q in list(self.subs):
                    q.put_nowait({"type": "fs", "root": self.root, "changes": ch})
        except asyncio.CancelledError:
            pass
        except Exception as e:  # noqa: BLE001
            for q in list(self.subs):
                q.put_nowait({"type": "fs_error", "root": self.root, "text": str(e)})


WATCHES: dict[str, Watch] = {}
NO_WATCH = {str(HOME), "/", "/tmp", str(HOME / "Projects")}


def watch_ok(root: str) -> bool:
    return root not in NO_WATCH and Path(root).is_dir()


# ---------------------------------------------------------------- auth
ALLOWED_HOSTS = set()


def host_ok(host: str) -> bool:
    return host in ALLOWED_HOSTS


def authed(req_cookies) -> bool:
    return secrets.compare_digest(req_cookies.get("cd_t", ""), TOKEN)


def use_login_code(code: str) -> bool:
    """One-time login codes written by the launcher: valid once, for 2 minutes."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{20,80}", code or ""):
        return False
    f = CFG / "login" / code
    try:
        fresh = time.time() - f.stat().st_mtime < 120
        f.unlink()
    except OSError:
        return False
    for old in (CFG / "login").iterdir():  # tidy up codes that were never used
        try:
            if time.time() - old.stat().st_mtime > 120:
                old.unlink()
        except OSError:
            pass
    return fresh


class Guard:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
        if not host_ok(headers.get("host", "")):
            if scope["type"] == "http":
                return await Response("bad host", 403)(scope, receive, send)
            return await send({"type": "websocket.close", "code": 4403})
        if scope["type"] == "websocket":
            origin = headers.get("origin", "")
            if origin and origin.split("//", 1)[-1] not in ALLOWED_HOSTS:
                return await send({"type": "websocket.close", "code": 4403})
        req = HTTPConnection(scope)
        if scope["type"] == "http" and scope["path"] == "/" and scope.get("method") == "GET" and req.query_params.get("c"):
            if use_login_code(req.query_params["c"]):
                resp = RedirectResponse("/", 303)
                resp.set_cookie("cd_t", TOKEN, httponly=True, samesite="strict", max_age=3600 * 24 * 365)
                return await resp(scope, receive, send)
        if scope["path"] in ("/icon.svg", "/manifest.webmanifest") or authed(req.cookies):
            return await self.app(scope, receive, send)
        if scope["type"] == "http":
            return await HTMLResponse(
                "<body style='background:#100d18;color:#eee;font:16px Saira,sans-serif;padding:40px'>"
                "<h2>claude-desk</h2><p>Open it with the <code>claude-desk</code> launcher: it logs "
                "this browser in with a one-time code (codes work once, for 2 minutes). "
                "Run <code>claude-desk --url</code> for a fresh link.</p></body>", 401)(scope, receive, send)
        return await send({"type": "websocket.close", "code": 4401})


# ---------------------------------------------------------------- api: runs
async def api_runs(req: Request):
    return JSONResponse([r.summary() for r in RUNS.values()])


async def api_run_create(req: Request):
    cfg = await req.json()
    cwd = Path(cfg.get("cwd") or HOME).expanduser()
    if not cwd.is_dir():
        return JSONResponse({"error": f"Folder not found: {cwd}"}, 400)
    if cfg.get("resume"):
        for r in RUNS.values():
            if r.session_id == cfg["resume"] and r.state not in ("dead", "closed") and not cfg.get("fork"):
                return JSONResponse(r.summary())
        f = session_file(cfg["resume"])
        if f and time.time() - f.stat().st_mtime < 90 and not cfg.get("fork") and not cfg.get("force"):
            return JSONResponse({"error": "busy", "text": "This session was written to in the last 90 s, so it may "
                                 "still be open in a terminal. Resuming it in two places mixes them up. "
                                 "Fork it instead, or resume anyway."}, 409)
    pid = cfg.get("prompt_id")
    if pid:
        p = next((x for x in load_presets() if x["id"] == pid), None)
        if p:
            cfg["prompt"] = p
    r = Run(cfg)
    RUNS[r.id] = r
    if cfg.get("resume"):
        info = await asyncio.to_thread(sdk.get_session_info, cfg["resume"])
        r.title = cfg.get("title") or (info.summary if info else "") or ""
        if cfg.get("fork") and r.title:
            r.title = "Fork: " + r.title
        r.emit("history", session_id=cfg["resume"], fork=bool(cfg.get("fork")))
    await r.start()
    broadcast_runs()
    if cfg.get("text") or cfg.get("images"):
        await r.send(cfg.get("text", ""), cfg.get("images"))
    return JSONResponse(r.summary())


def get_run(req: Request) -> Run:
    r = RUNS.get(req.path_params["rid"])
    if not r:
        raise KeyError("That session is not open any more (the server may have restarted).")
    return r


async def api_run_action(req: Request):
    try:
        r = get_run(req)
    except KeyError as e:
        return JSONResponse({"error": str(e)}, 404)
    act = req.path_params["act"]
    body = await req.json() if req.method == "POST" else {}
    try:
        if act == "send":
            if r.state in ("dead", "closed"):
                return JSONResponse({"error": "This session has stopped. Resume it from the session list."}, 409)
            mid = await r.send(body.get("text", ""), body.get("images"))
            return JSONResponse({"ok": True, "uuid": mid})
        if act == "interrupt":
            for fut, _ in list(r.pending.values()):
                if not fut.done():
                    fut.set_result({"behavior": "deny", "message": "Interrupted by the user.", "interrupt": True})
            await r.client.interrupt()
            r.emit("system", subtype="interrupted", data={})
            return JSONResponse({"ok": True})
        if act == "perm":
            ok = r.answer(body["id"], body)
            return JSONResponse({"ok": ok} if ok else {"error": "That question was already answered."}, 200 if ok else 409)
        if act == "mode":
            await r.client.set_permission_mode(body["mode"])
            r.mode = body["mode"]
            r.emit("system", subtype="mode", data={"mode": r.mode})
            broadcast_runs()
            return JSONResponse({"ok": True})
        if act == "model":
            await r.client.set_model(body.get("model") or None)
            r.model = body.get("model") or None
            r.emit("system", subtype="model", data={"model": r.model or "default"})
            broadcast_runs()
            return JSONResponse({"ok": True})
        if act == "effort":
            if r.state != "idle":
                return JSONResponse({"error": "Change effort when Claude has finished this step (or press Esc first)."}, 409)
            v = body.get("effort") or "auto"
            if v not in ("low", "medium", "high", "xhigh", "max", "auto"):
                return JSONResponse({"error": "unknown effort level"}, 400)
            r.quiet += 1
            r.effort = None if v == "auto" else v
            r.set_state("running")
            await r.client.query("/effort " + v)
            broadcast_runs()
            return JSONResponse({"ok": True})
        if act == "rewind":
            await r.client.rewind_files(body["uuid"])
            r.emit("system", subtype="rewound", data={"uuid": body["uuid"]})
            return JSONResponse({"ok": True})
        if act == "stop":
            await r.stop()
            if body.get("forget"):
                RUNS.pop(r.id, None)
            broadcast_runs()
            return JSONResponse({"ok": True})
        if act == "title":
            r.title = body.get("title", "").strip()
            if r.session_id and r.title:
                try:
                    sdk.rename_session(r.session_id, r.title)
                except Exception:
                    pass
            broadcast_runs()
            return JSONResponse({"ok": True})
        if act == "changes":
            out = []
            for ch in sorted(r.changes.values(), key=lambda c: -c.get("last", 0)):
                now = read_text(ch["path"])
                d = udiff(ch["orig"], now, Path(ch["path"]).name)
                out.append({"path": ch["path"], "n": ch["n"], "last": ch.get("last"),
                            "changed_since": now != ch.get("cur"), **d})
            return JSONResponse(out)
        if act == "context":
            await r.refresh_context()
            return JSONResponse(r.context or {})
        if act == "stderr":
            return JSONResponse({"lines": r.stderr})
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": f"{act} failed: {e}"}, 500)
    return JSONResponse({"error": "unknown action"}, 404)


# ---------------------------------------------------------------- api: sessions
def hidden_ids() -> set:
    return set(jload(CFG / "hidden.json", []))


async def api_sessions(req: Request):
    q = req.query_params
    limit = int(q.get("limit", 300))
    rows = await asyncio.to_thread(sdk.list_sessions, q.get("dir") or None, limit, int(q.get("offset", 0)))
    live = {r.session_id: r.id for r in RUNS.values() if r.session_id and r.state not in ("dead", "closed")}
    out = []
    for s in rows:
        d = plain(s)
        d["live"] = live.get(s.session_id)
        out.append(d)
    return JSONResponse(out)


IMG_INLINE = 60_000  # base64 characters kept inline; bigger images load on demand


def _images(o: dict):
    """Every image block in a transcript entry, in a fixed order (used for lazy image refs)."""
    c = (o.get("message") or {}).get("content")
    if not isinstance(c, list):
        return
    for b in c:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "image":
            yield b
        elif b.get("type") == "tool_result" and isinstance(b.get("content"), list):
            for x in b["content"]:
                if isinstance(x, dict) and x.get("type") == "image":
                    yield x


def _slim_images(o: dict, sid: str, offset: int):
    for k, im in enumerate(_images(o)):
        src = im.get("source") or {}
        data = src.get("data") or ""
        if len(data) > IMG_INLINE:
            im["source"] = {"type": "ref", "media_type": src.get("media_type"),
                            "url": f"/api/sessions/{sid}/img?ref={offset}:{k}", "kb": len(data) * 3 // 4 // 1024}


def parse_transcript(sid: str) -> list[dict]:
    """A saved session as the same event list the live view uses.

    Walks back from the newest message through parentUuid, and across each compaction
    through logicalParentUuid (the SDK's reader stops at the last compaction, which made
    long sessions look like a single "continued from a previous conversation" message).
    Tool results of parallel tool calls are kept too.
    """
    f = session_file(sid)
    if not f:
        return []
    ents: dict[str, dict] = {}
    order: list[dict] = []
    with f.open("rb") as fh:
        off = 0
        for raw in fh:
            start = off
            off += len(raw)
            if b'"uuid"' not in raw:
                continue
            try:
                o = json.loads(raw)
            except Exception:
                continue
            t = o.get("type")
            if o.get("isSidechain") or not o.get("uuid"):
                continue
            show = t in ("user", "assistant") or (t == "system" and o.get("subtype") == "compact_boundary")
            if show:
                _slim_images(o, sid, start)
            else:  # only needed to walk the chain
                t, o = "skip", {"uuid": o["uuid"], "parentUuid": o.get("parentUuid"), "logicalParentUuid": o.get("logicalParentUuid")}
            e = {"t": t, "uuid": o["uuid"], "parent": o.get("parentUuid"), "logical": o.get("logicalParentUuid"),
                 "o": o}
            ents[o["uuid"]] = e
            order.append(e)
    leaf = next((e for e in reversed(order) if e["t"] in ("user", "assistant")), None)
    chain: set[str] = set()
    cur = leaf
    while cur and cur["uuid"] not in chain:
        chain.add(cur["uuid"])
        nxt = cur["parent"] or cur["logical"]
        cur = ents.get(nxt) if nxt else None
    mids = {(e["o"].get("message") or {}).get("id") for e in order if e["uuid"] in chain and e["t"] == "assistant"}
    keep = set(chain)
    for e in order:  # parallel tool calls/results hang off the chain as siblings
        if e["uuid"] in keep or e["parent"] not in keep:
            continue
        m = e["o"].get("message") or {}
        c = m.get("content")
        if e["t"] == "assistant" and m.get("id") in mids:
            keep.add(e["uuid"])
        elif e["t"] == "user" and isinstance(c, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c):
            keep.add(e["uuid"])
    events, seq = [], 0
    for e in order:
        if e["uuid"] not in keep or e["t"] == "skip":
            continue
        o = e["o"]
        seq += 1
        if e["t"] == "system":
            md = o.get("compactMetadata") or {}
            events.append({"seq": seq, "type": "system", "subtype": "compact_boundary",
                           "data": {"trigger": md.get("trigger"), "preTokens": md.get("preTokens")}, "ts": o.get("timestamp")})
            continue
        msg = o.get("message") or {}
        content = msg.get("content")
        if e["t"] == "user":
            if o.get("isMeta"):
                continue
            if o.get("isCompactSummary"):
                txt = content if isinstance(content, str) else "\n".join(b.get("text", "") for b in content or [] if isinstance(b, dict))
                events.append({"seq": seq, "type": "compact_summary", "text": txt, "ts": o.get("timestamp")})
                continue
            if isinstance(content, str):
                events.append({"seq": seq, "type": "user", "text": content, "uuid": e["uuid"], "ts": o.get("timestamp")})
                continue
            texts, imgs = [], []
            for b in content or []:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_result":
                    seq += 1
                    tr = o.get("toolUseResult")
                    extra = {k: clip(v, 20000) if isinstance(v, str) else v for k, v in tr.items()
                             if k not in ("originalFile", "file")} if isinstance(tr, dict) else None
                    events.append({"seq": seq, "type": "tool_result", "tool_use_id": b.get("tool_use_id"),
                                   "content": clip_content(b.get("content")), "is_error": b.get("is_error"),
                                   "extra": plain(extra)})
                elif b.get("type") == "text":
                    texts.append(b.get("text", ""))
                elif b.get("type") == "image":
                    src = b.get("source") or {}
                    imgs.append({"media_type": src.get("media_type"), "data": src.get("data"), "url": src.get("url")})
            if texts or imgs:
                events.append({"seq": seq, "type": "user", "text": "\n".join(texts), "images": imgs, "uuid": e["uuid"],
                               "ts": o.get("timestamp")})
        else:
            blocks = []
            for b in content or []:
                if not isinstance(b, dict):
                    continue
                t = b.get("type")
                if t == "text":
                    blocks.append({"type": "text", "text": b.get("text", "")})
                elif t == "thinking":
                    blocks.append({"type": "thinking", "text": b.get("thinking", "")})
                elif t == "tool_use":
                    blocks.append({"type": "tool_use", "id": b.get("id"), "name": b.get("name"), "input": b.get("input")})
            if blocks:
                events.append({"seq": seq, "type": "assistant", "blocks": blocks, "mid": msg.get("id"),
                               "model": msg.get("model"), "ts": o.get("timestamp")})
    return events


async def api_session_img(req: Request):
    """One image from a transcript, read straight from its line in the .jsonl."""
    f = session_file(req.path_params["sid"])
    try:
        off, k = (int(x) for x in req.query_params.get("ref", "").split(":"))
        with f.open("rb") as fh:
            fh.seek(off)
            o = json.loads(fh.readline())
        im = list(_images(o))[k]
        src = im["source"]
        import base64
        return Response(base64.b64decode(src["data"]), media_type=src.get("media_type") or "image/png",
                        headers={"Cache-Control": "private, max-age=86400"})
    except Exception:
        return Response("image not found", 404)


async def api_session(req: Request):
    sid = req.path_params["sid"]
    act = req.path_params.get("act", "")
    f = session_file(sid)
    if not f:
        return JSONResponse({"error": "Session file not found."}, 404)
    try:
        if req.method == "GET" and not act:
            info = await asyncio.to_thread(sdk.get_session_info, sid)
            events = await asyncio.to_thread(parse_transcript, sid)
            return JSONResponse({"info": plain(info), "events": events, "file": str(f),
                                 "mtime": f.stat().st_mtime, "size": f.stat().st_size})
        body = await req.json() if req.method == "POST" else {}
        if act == "rename":
            await asyncio.to_thread(sdk.rename_session, sid, body["title"])
        elif act == "tag":
            await asyncio.to_thread(sdk.tag_session, sid, body.get("tag") or None)
        elif act == "fork":
            res = await asyncio.to_thread(sdk.fork_session, sid, None, body.get("up_to") or None, body.get("title") or None)
            return JSONResponse(plain(res))
        elif act == "delete":
            dest = DATA / "trash" / f"{int(time.time())}-{sid}"
            dest.mkdir(parents=True)
            (dest / "from.txt").write_text(str(f.parent))
            shutil.move(str(f), dest / f.name)
            sub = f.parent / sid
            if sub.is_dir():
                shutil.move(str(sub), dest / sid)
            return JSONResponse({"ok": True, "trash": str(dest)})
        else:
            return JSONResponse({"error": "unknown"}, 404)
        return JSONResponse({"ok": True})
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": str(e)}, 500)


async def api_trash(req: Request):
    t = DATA / "trash"
    if req.method == "POST":
        body = await req.json()
        d = t / body["name"]
        if not d.is_dir():
            return JSONResponse({"error": "not in trash"}, 404)
        src = Path((d / "from.txt").read_text())
        for p in d.iterdir():
            if p.name != "from.txt":
                shutil.move(str(p), src / p.name)
        shutil.rmtree(d)
        return JSONResponse({"ok": True})
    out = []
    for d in sorted(t.iterdir(), reverse=True):
        j = next(d.glob("*.jsonl"), None)
        title = ""
        if j:
            with j.open() as fh:
                for line in fh:
                    if '"type":"user"' in line or '"type": "user"' in line:
                        try:
                            c = json.loads(line)["message"]["content"]
                            title = (c if isinstance(c, str) else next((b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text"), ""))[:100]
                        except Exception:
                            pass
                        if title:
                            break
        out.append({"name": d.name, "title": title, "deleted": int(d.name.split("-")[0])})
    return JSONResponse(out)


# ---------------------------------------------------------------- api: files
async def api_fs_list(req: Request):
    p = Path(req.query_params.get("path") or HOME).expanduser()
    if not p.is_dir():
        return JSONResponse({"error": f"Not a folder: {p}"}, 404)
    hidden = req.query_params.get("hidden") == "1"
    out = []
    try:
        for c in p.iterdir():
            if not hidden and c.name.startswith(".") and c.name not in (".claude",):
                continue
            try:
                st = c.stat()
                out.append({"name": c.name, "dir": c.is_dir(), "size": st.st_size, "mtime": st.st_mtime})
            except OSError:
                out.append({"name": c.name, "dir": False, "size": 0, "mtime": 0, "broken": True})
    except PermissionError:
        return JSONResponse({"error": f"No permission to read {p}"}, 403)
    out.sort(key=lambda e: (not e["dir"], e["name"].lower()))
    return JSONResponse({"path": str(p), "parent": str(p.parent), "entries": out[:3000],
                         "more": max(0, len(out) - 3000)})


async def api_fs_read(req: Request):
    p = Path(req.query_params.get("path", "")).expanduser()
    if not p.is_file():
        return JSONResponse({"error": f"Not a file: {p}"}, 404)
    st = p.stat()
    mime = mimetypes.guess_type(p.name)[0] or ""
    if mime.startswith(("image/", "video/", "audio/")) or p.suffix.lower() == ".pdf":
        return JSONResponse({"path": str(p), "kind": "media", "mime": mime, "size": st.st_size, "mtime": st.st_mtime})
    t = read_text(p)
    if t is None:
        return JSONResponse({"path": str(p), "kind": "binary", "size": st.st_size, "mtime": st.st_mtime})
    return JSONResponse({"path": str(p), "kind": "text", "text": t, "size": st.st_size, "mtime": st.st_mtime})


async def api_fs_stat(req: Request):
    p = Path(req.query_params.get("path", "")).expanduser()
    return JSONResponse({"path": str(p), "exists": p.exists(), "dir": p.is_dir()})


async def api_fs_raw(req: Request):
    p = Path(req.query_params.get("path", "")).expanduser()
    if not p.is_file():
        return Response("not found", 404)
    return FileResponse(p)


async def api_fs_write(req: Request):
    """Save a text file from the editors (CLAUDE.md, skills, memory...). Keeps a backup."""
    body = await req.json()
    p = Path(body["path"]).expanduser()
    text = body.get("text", "")
    if p.exists():
        if body.get("mtime") and abs(p.stat().st_mtime - float(body["mtime"])) > 0.001:
            return JSONResponse({"error": "changed", "text": "This file changed on disk since you opened it "
                                 "(Claude or another program wrote to it). Reload it first."}, 409)
        b = DATA / "backups" / f"{time.strftime('%Y%m%d-%H%M%S')}-{p.name}"
        shutil.copy2(p, b)
        (DATA / "backups" / (b.name + ".from")).write_text(str(p))
    else:
        p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text)
    return JSONResponse({"ok": True, "mtime": p.stat().st_mtime})


async def api_fs_delete(req: Request):
    """Move a file or folder to claude-desk's trash (never a hard delete)."""
    body = await req.json()
    p = Path(body["path"]).expanduser()
    if not p.exists():
        return JSONResponse({"error": "not found"}, 404)
    dest = DATA / "trash" / f"{int(time.time())}-file-{p.name}"
    dest.mkdir(parents=True)
    (dest / "from.txt").write_text(str(p.parent))
    shutil.move(str(p), dest / p.name)
    return JSONResponse({"ok": True, "trash": str(dest)})


async def api_git(req: Request):
    cwd = req.query_params.get("cwd", "")
    if not Path(cwd).is_dir():
        return JSONResponse({"error": "no folder"}, 404)

    async def run(*a):
        p = await asyncio.create_subprocess_exec("git", "-C", cwd, *a, stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.PIPE)
        o, e = await p.communicate()
        return p.returncode, o.decode("utf-8", "replace"), e.decode("utf-8", "replace")

    rc, top, _ = await run("rev-parse", "--show-toplevel")
    if rc != 0:
        return JSONResponse({"git": False})
    _, status, _ = await run("status", "--porcelain=v1", "-b")
    _, diff, _ = await run("diff", "HEAD", "--no-color", "--stat=200", "-p")
    return JSONResponse({"git": True, "top": top.strip(), "status": status, "diff": clip(diff, 600_000)})


# ---------------------------------------------------------------- api: prompts, docs, skills
def load_presets() -> list[dict]:
    return jload(CFG / "presets.json", [])


async def api_presets(req: Request):
    if req.method == "PUT":
        v = await req.json()
        old = CFG / "presets.json"
        if old.exists():
            shutil.copy2(old, DATA / "backups" / f"{time.strftime('%Y%m%d-%H%M%S')}-presets.json")
        jsave(old, v)
        return JSONResponse({"ok": True})
    return JSONResponse(load_presets())


async def api_prefs(req: Request):
    f = CFG / "prefs.json"
    if req.method == "PUT":
        jsave(f, await req.json())
        return JSONResponse({"ok": True})
    return JSONResponse(jload(f, {}))


def file_entry(p: Path, label: str, group: str, editable=True, note="") -> dict:
    st = p.stat() if p.exists() else None
    return {"path": str(p), "label": label, "group": group, "exists": bool(st), "editable": editable,
            "size": st.st_size if st else 0, "mtime": st.st_mtime if st else 0, "note": note}


async def api_docs(req: Request):
    cwd = Path(req.query_params.get("cwd") or HOME).expanduser()
    out = [file_entry(CLAUDE / "CLAUDE.md", "Global CLAUDE.md", "Instructions", note="Loaded in every session"),
           file_entry(CLAUDE / "settings.json", "Global settings.json", "Settings")]
    if cwd != HOME:
        out += [file_entry(cwd / "CLAUDE.md", "Project CLAUDE.md", "Instructions", note=str(cwd)),
                file_entry(cwd / "CLAUDE.local.md", "Project CLAUDE.local.md", "Instructions", note="personal, not shared"),
                file_entry(cwd / ".claude" / "settings.json", "Project settings.json", "Settings"),
                file_entry(cwd / ".claude" / "settings.local.json", "Project settings.local.json", "Settings")]
    mem = CLAUDE / "projects" / slug_for(str(cwd)) / "memory"
    if mem.is_dir():
        for p in sorted(mem.glob("*.md")):
            out.append(file_entry(p, p.name, "Memory", note=str(cwd)))
    return JSONResponse(out)


def frontmatter(text: str) -> dict:
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n", text or "", re.S)
    out = {}
    if m:
        for line in m.group(1).splitlines():
            mm = re.match(r"^([A-Za-z_-]+):\s*(.*)$", line)
            if mm:
                out[mm.group(1)] = mm.group(2).strip().strip('"').strip("'")
    return out


def skill_dirs(cwd: Path) -> list[tuple[str, Path, bool, str]]:
    """(scope, folder holding skill dirs or md files, editable, kind)"""
    d = [("user", CLAUDE / "skills", True, "skill"), ("user", CLAUDE / "agents", True, "agent"),
         ("user", CLAUDE / "commands", True, "command")]
    if cwd != HOME:
        d += [("project", cwd / ".claude" / "skills", True, "skill"), ("project", cwd / ".claude" / "agents", True, "agent"),
              ("project", cwd / ".claude" / "commands", True, "command")]
    return d


async def api_skills(req: Request):
    cwd = Path(req.query_params.get("cwd") or HOME).expanduser()
    out = []
    for scope, base, editable, kind in skill_dirs(cwd):
        if not base.is_dir():
            continue
        if kind == "skill":
            for s in sorted(base.glob("*/SKILL.md")):
                fm = frontmatter(read_text(s) or "")
                out.append({"kind": kind, "scope": scope, "editable": editable, "path": str(s), "dir": str(s.parent),
                            "name": fm.get("name") or s.parent.name, "description": fm.get("description", ""),
                            "files": sorted(str(x.relative_to(s.parent)) for x in s.parent.rglob("*") if x.is_file())[:60]})
        else:
            for s in sorted(base.glob("**/*.md")):
                fm = frontmatter(read_text(s) or "")
                out.append({"kind": kind, "scope": scope, "editable": editable, "path": str(s),
                            "name": fm.get("name") or s.stem, "description": fm.get("description", "")})
    synced = CLAUDE / "skills" / "synced"
    for s in sorted(synced.glob("*/*/SKILL.md")) if synced.is_dir() else []:
        fm = frontmatter(read_text(s) or "")
        out.append({"kind": "skill", "scope": "claude.ai", "editable": False, "path": str(s), "dir": str(s.parent),
                    "name": fm.get("name") or s.parent.name, "description": fm.get("description", ""),
                    "note": "Synced from claude.ai: edit it there, local edits get overwritten."})
    plug = CLAUDE / "plugins"
    if plug.is_dir():
        seen = set()
        for s in sorted(plug.glob("**/skills/*/SKILL.md")):
            fm = frontmatter(read_text(s) or "")
            key = fm.get("name") or s.parent.name
            if key in seen:
                continue
            seen.add(key)
            out.append({"kind": "skill", "scope": "plugin", "editable": False, "path": str(s), "dir": str(s.parent),
                        "name": key, "description": fm.get("description", ""), "note": "From a plugin (read-only)."})
    return JSONResponse(out)


async def api_skill_create(req: Request):
    b = await req.json()
    cwd = Path(b.get("cwd") or HOME).expanduser()
    kind, scope = b.get("kind", "skill"), b.get("scope", "user")
    name = re.sub(r"[^a-z0-9-]", "-", (b.get("name") or "").strip().lower()).strip("-")
    if not name:
        return JSONResponse({"error": "Give it a name (letters, numbers, dashes)."}, 400)
    root = (CLAUDE if scope == "user" else cwd / ".claude") / {"skill": "skills", "agent": "agents", "command": "commands"}[kind]
    desc = (b.get("description") or "").replace("\n", " ").strip()
    if kind == "skill":
        p = root / name / "SKILL.md"
        text = f"---\nname: {name}\ndescription: {desc or 'What this skill does and when Claude should use it.'}\n---\n\n# {name}\n\n{b.get('body') or 'Instructions for Claude go here.'}\n"
    elif kind == "agent":
        p = root / f"{name}.md"
        text = f"---\nname: {name}\ndescription: {desc or 'When Claude should hand work to this agent.'}\n---\n\n{b.get('body') or 'You are a specialised agent. Describe its job here.'}\n"
    else:
        p = root / f"{name}.md"
        text = f"---\ndescription: {desc or 'What /' + name + ' does'}\n---\n\n{b.get('body') or 'The prompt this command sends. Use $ARGUMENTS for what follows the command.'}\n"
    if p.exists():
        return JSONResponse({"error": f"{p} already exists."}, 409)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text)
    return JSONResponse({"ok": True, "path": str(p)})


def boot_time() -> float:
    try:
        for line in open("/proc/stat"):
            if line.startswith("btime "):
                return float(line.split()[1])
    except Exception:
        pass
    return 0.0


async def api_fonts(req: Request):
    """Installed monospace font families (fontconfig)."""
    if not shutil.which("fc-list"):
        return JSONResponse([])
    p = await asyncio.create_subprocess_exec("fc-list", ":spacing=mono", "family", stdout=asyncio.subprocess.PIPE,
                                             stderr=asyncio.subprocess.DEVNULL)
    o, _ = await p.communicate()
    fams = sorted({l.split(",")[0].strip() for l in o.decode("utf-8", "replace").splitlines()
                   if l.strip() and not re.search(r"Emoji|SignWriting|Symbol", l)})
    return JSONResponse(fams)


REOPEN = DATA / "reopen.json"


async def api_restart(req: Request):
    """Restart the server from the UI. Open sessions are written down and reopened after."""
    keep = []
    for r in RUNS.values():
        if r.session_id and r.state not in ("dead", "closed"):
            keep.append({"resume": r.session_id, "cwd": r.cwd, "model": r.model, "mode": r.mode, "effort": r.effort,
                         "title": r.title, "prompt": r.cfg.get("prompt"), "thinking": r.cfg.get("thinking", True)})
    jsave(REOPEN, keep)
    launcher = HERE / "claude-desk"
    log = open(Path(os.environ.get("XDG_STATE_HOME", HOME / ".local/state")) / "claude-desk.log", "ab")
    import subprocess
    subprocess.Popen([str(launcher), "--restart"], start_new_session=True, stdout=log, stderr=log, stdin=subprocess.DEVNULL)
    return JSONResponse({"ok": True, "reopen": len(keep)})


async def reopen_sessions():
    """After a restart from the UI, bring back the sessions that were open."""
    items = jload(REOPEN, [])
    REOPEN.unlink(missing_ok=True)
    for cfg in items:
        try:
            if not Path(cfg.get("cwd") or "").is_dir():
                continue
            r = Run(cfg)
            RUNS[r.id] = r
            r.emit("history", session_id=cfg["resume"], fork=False)
            await r.start()
            if r.effort:
                r.quiet += 1
                await r.client.query("/effort " + r.effort)
        except Exception as e:  # noqa: BLE001
            print("could not reopen", cfg.get("resume"), e, file=sys.stderr)
    broadcast_runs()


async def api_info(req: Request):
    claude = shutil.which("claude")
    ver = ""
    if claude:
        p = await asyncio.create_subprocess_exec(claude, "--version", stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.DEVNULL)
        o, _ = await p.communicate()
        ver = o.decode().strip()
    projects = []
    pd = HOME / "Projects"
    if pd.is_dir():
        for g in sorted(pd.iterdir()):
            if g.is_dir() and not g.name.startswith("."):
                projects.append(str(g))
                try:
                    for c in sorted(g.iterdir()):
                        if c.is_dir() and not c.name.startswith(".") and c.name not in ("node_modules", "__pycache__"):
                            projects.append(str(c))
                except OSError:
                    pass
        projects = projects[:300]
    recent = []
    try:
        for s in sdk.list_sessions(None, 200, 0):
            if s.cwd and s.cwd not in recent:
                recent.append(s.cwd)
    except Exception:
        pass
    mode = (jload(CLAUDE / "settings.json", {}).get("permissions") or {}).get("defaultMode", "default")
    return JSONResponse({"claude": claude, "version": ver, "home": str(HOME), "projects": projects,
                         "recent_cwds": recent[:20], "sdk": getattr(sdk, "__version__", ""),
                         "tmproot": str(TMPROOT), "defaultMode": mode, "boot": boot_time()})


# ---------------------------------------------------------------- websocket
async def ws_main(ws: WebSocket):
    await ws.accept()
    SOCKETS.add(ws)
    out: asyncio.Queue = asyncio.Queue()
    sub_run: Run | None = None
    sub_watch: set[str] = set()

    async def pump():
        while True:
            ev = await out.get()
            await ws.send_json(ev)

    pumper = asyncio.create_task(pump())
    try:
        await ws.send_json({"type": "runs", "runs": [r.summary() for r in RUNS.values()]})
        while True:
            msg = await ws.receive_json()
            t = msg.get("type")
            if t == "sub":
                if sub_run:
                    sub_run.subs.discard(out)
                sub_run = RUNS.get(msg.get("run"))
                if sub_run:
                    since = int(msg.get("since", 0))
                    backlog = [e for e in sub_run.events if e["seq"] > since]
                    await ws.send_json({"type": "backlog", "run": sub_run.id, "events": backlog,
                                        "pending": [i for _, i in sub_run.pending.values()],
                                        "summary": sub_run.summary(), "init": sub_run.init})
                    sub_run.subs.add(out)
            elif t == "watch":
                roots = [r for r in msg.get("roots", []) if r and watch_ok(r)]
                for r in sub_watch - set(roots):
                    w = WATCHES.get(r)
                    if w:
                        w.subs.discard(out)
                        if not w.subs:
                            w.task.cancel()
                            WATCHES.pop(r, None)
                for r in set(roots) - sub_watch:
                    w = WATCHES.get(r) or WATCHES.setdefault(r, Watch(r))
                    w.subs.add(out)
                sub_watch = set(roots)
                await ws.send_json({"type": "watching", "roots": sorted(sub_watch),
                                    "refused": [r for r in msg.get("roots", []) if r and not watch_ok(r)]})
            elif t == "ping":
                await ws.send_json({"type": "pong"})
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        SOCKETS.discard(ws)
        pumper.cancel()
        if sub_run:
            sub_run.subs.discard(out)
        for r in sub_watch:
            w = WATCHES.get(r)
            if w:
                w.subs.discard(out)
                if not w.subs:
                    w.task.cancel()
                    WATCHES.pop(r, None)


# ---------------------------------------------------------------- app
class FreshStatic(StaticFiles):
    """Static files the browser re-checks every time (ETag makes that cheap), so updates show at once."""

    def file_response(self, *a, **k):
        r = super().file_response(*a, **k)
        r.headers["Cache-Control"] = "no-cache"
        return r


async def index(req: Request):
    return FileResponse(HERE / "static" / "index.html", headers={"Cache-Control": "no-store"})


async def ping(req: Request):
    return JSONResponse({"ok": True, "runs": len(RUNS)})


@contextlib.asynccontextmanager
async def lifespan(app):
    if REOPEN.exists():
        asyncio.create_task(reopen_sessions())
    yield
    for r in list(RUNS.values()):
        try:
            await asyncio.wait_for(r.stop(), 5)
        except Exception:
            pass


routes = [
    Route("/", index),
    Route("/api/ping", ping),
    Route("/api/info", api_info),
    Route("/api/restart", api_restart, methods=["POST"]),
    Route("/api/fonts", api_fonts),
    Route("/api/runs", api_runs),
    Route("/api/runs", api_run_create, methods=["POST"]),
    Route("/api/runs/{rid}/{act}", api_run_action, methods=["GET", "POST"]),
    Route("/api/sessions", api_sessions),
    Route("/api/sessions/{sid}/img", api_session_img),
    Route("/api/sessions/{sid}", api_session),
    Route("/api/sessions/{sid}/{act}", api_session, methods=["POST"]),
    Route("/api/trash", api_trash, methods=["GET", "POST"]),
    Route("/api/fs/list", api_fs_list),
    Route("/api/fs/read", api_fs_read),
    Route("/api/fs/raw", api_fs_raw),
    Route("/api/fs/stat", api_fs_stat),
    Route("/api/fs/write", api_fs_write, methods=["POST"]),
    Route("/api/fs/delete", api_fs_delete, methods=["POST"]),
    Route("/api/git", api_git),
    Route("/api/presets", api_presets, methods=["GET", "PUT"]),
    Route("/api/prefs", api_prefs, methods=["GET", "PUT"]),
    Route("/api/docs", api_docs),
    Route("/api/skills", api_skills),
    Route("/api/skills", api_skill_create, methods=["POST"]),
    WebSocketRoute("/ws", ws_main),
    Mount("/", FreshStatic(directory=HERE / "static"), name="static"),
]


def main():
    global PORT
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=PORT)
    a = ap.parse_args()
    PORT = a.port
    ALLOWED_HOSTS.update({f"127.0.0.1:{PORT}", f"localhost:{PORT}"})
    app = Starlette(routes=routes, lifespan=lifespan)
    uvicorn.run(Guard(app), host="127.0.0.1", port=PORT, log_level="warning", ws_max_size=64 * 1024 * 1024)


if __name__ == "__main__":
    main()
