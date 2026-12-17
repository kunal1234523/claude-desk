# Claude Desk

A local web UI for your own Claude Code. It drives the `claude` CLI you already have installed
(through the Claude Agent SDK), so every tool runs on your machine with your login, settings,
CLAUDE.md, skills, MCP servers, hooks and permission rules. Nothing goes anywhere Claude Code
itself doesn't already talk to.

## Install

Needs: Linux or WSL2, [uv](https://docs.astral.sh/uv/), and Claude Code (`claude` on PATH, logged in).

```sh
git clone <this repo> ~/claude-desk
cd ~/claude-desk
uv sync                    # makes .venv; the SDK is built from source (no 2nd copy of the CLI)
./claude-desk              # starts the server and opens the app window
ln -s "$PWD/claude-desk" ~/.local/bin/claude-desk   # optional: run it from anywhere
```

```
claude-desk            start (if needed) and open the app window
claude-desk --url      print a one-time login link instead of opening a browser
claude-desk --stop     stop the server (open sessions end; they stay in History)
claude-desk --status
claude-desk --restart  stop + start
```

In the app, the ⟳ button (sidebar header, or Settings → Restart server) restarts the server;
sessions that were open are reopened automatically with their model, mode and effort.

### WSL (Windows)
Run it inside WSL, where your `claude` lives. The launcher opens Chrome, or else Edge, on the
Windows side in app mode; WSL2 forwards `127.0.0.1` from Windows to the server. Notes:
- Keep projects in the Linux filesystem (`~/…`), not `/mnt/c/…`: live file updates use inotify,
  which doesn't see changes on Windows drives (it is also much faster).
- The font list in Settings comes from Linux (`fc-list`); the page is drawn by the Windows
  browser, so pick a font installed on Windows (Cascadia Code and Consolas are fallbacks).
- If the window can't connect, check that `localhostForwarding` isn't turned off in `.wslconfig`,
  or open the link from `claude-desk --url` yourself.
- `CLAUDE_DESK_BROWSER=/path/to/browser` picks the browser; `CLAUDE_DESK_PORT` the port (7830).

## What it does
- **Chat** with live streaming text, thinking summaries, and the tool input being written
  (you watch a Write/Edit's content arrive before it runs).
- **Tool cards**: Bash command + output, Edit/Write with real before→after diffs (read from
  disk by hooks), images Claude looked at (click for a full-screen viewer), todo lists, agent
  activity nested under its Agent call, "open ↗" to show any file in the side panel.
- **Permissions**: diff preview of the edit, Yes / Always (adds the CLI's suggested rule) /
  No (+ optional message) / No + stop. Claude's multiple-choice questions and plan approval.
  Model, effort and permission mode can be changed during a session.
- **Side panel**: Changes (every file edited this session, diffed against how it was before the
  session touched it, plus files changed by commands), Files (live), Scratch (Claude's
  scratchpad), Tasks (background command output, live), Git (status + diff), Info.
- **Sessions**: every Claude Code session, including ones started in a terminal: search, read
  (full history across compactions), resume, fork, rename, tag, delete (to Trash), and "↶" to
  undo Claude's file edits back to a message. Files that are gone from disk (`/tmp` is cleared on
  reboot) are shown from the copy kept in the transcript.
- **Skills, agents, slash commands**: list, create, edit, delete. claude.ai-synced and plugin
  skills are shown read-only.
- **Instructions**: edit global/project CLAUDE.md, settings.json, and the project's memory files.
- **Prompt presets**: extra system-prompt text you pick per session (or replace the whole prompt).
- **Look**: code and text fonts (default JetBrains Mono Nerd Font), sizes, ligatures, and 12 code
  colour schemes (default Flexoki Dark). The highlighter is `static/hl.js`, no libraries.

Saving a file from the editors keeps a backup in `~/.local/share/claude-desk/backups`; deletes
go to `~/.local/share/claude-desk/trash` (restore from the Trash page). Nothing is hard-deleted.

## Security
This app can run anything Claude Code can, so it only listens on `127.0.0.1` and every request
needs an access key:
- The key is random, made on first start, and kept in `~/.config/claude-desk/token` (mode 600,
  folder 700). It is never put in a URL. The launcher logs the browser in with a **one-time
  code** (valid once, for 2 minutes), which the server swaps for an HttpOnly, SameSite=Strict
  cookie.
- Requests must carry `Host: 127.0.0.1:<port>` or `localhost:<port>` (blocks DNS rebinding), and
  WebSocket connections must come from that origin. Other websites can't call the API.
- There is no LAN/phone mode on purpose.
- Permission prompts are Claude Code's own: claude-desk only shows them and sends your answer.

To log every browser out, delete `~/.config/claude-desk/token` and restart.

## Keys
Ctrl+N new · Ctrl+K search · Esc stop Claude · Shift+Tab permission mode · Alt+A/S/D
Yes/Always/No · Alt+1…6 panel tabs · Ctrl+J panel · Ctrl+B sidebar · Ctrl+S save in editors ·
R resume (in a transcript) · in the image viewer: A/D or ←/→, F actual size, Esc.

## Files
`server.py` (Starlette + Claude Agent SDK), `static/` (plain JS/CSS, no build step), `claude-desk`
(launcher). Settings: `~/.config/claude-desk/` (token, prefs, presets). Data:
`~/.local/share/claude-desk/` (backups, trash). Log: `~/.local/state/claude-desk.log`.
