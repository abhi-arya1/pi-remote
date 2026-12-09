# pi-remote

Low-latency remote TUI + headless daemon for [Pi](https://pi.dev), built directly on Pi's own `@earendil-works/pi-tui` components and colocated with [`abhi-arya1/pi-extensions`](https://github.com/abhi-arya1/pi-extensions).

Instead of streaming terminal PTY keystrokes over a 300ms international link, `pi-remote` runs:
- **Daemon (`abhia`):** manages persistent `pi --mode rpc` sessions over WebSocket, buffers events for instant reconnect, and exposes `/health` + session multiplexing.
- **TUI Client (`abhi mbp`):** renders Pi's exact native components (`AssistantMessageComponent`, `UserMessageComponent`, `ToolExecutionComponent`, `CustomEditor`, `ExtensionSelectorComponent`, etc.) locally at **0ms typing/scrolling latency**, automatically loading `themes/clean-dark.json` and `extensions/compact-ui.ts` from the sibling `../pi-extensions` repo.

## Layout (colocated with `pi-extensions`)

```text
~/Code/
├── pi-extensions/   # github.com/abhi-arya1/pi-extensions (clean-dark + compact-ui)
└── pi-remote/       # github.com/abhi-arya1/pi-remote (this repo)
```

`pi-remote` automatically locates `../pi-extensions` (or `$PI_EXTENSIONS_DIR`) and Pi's managed install (`~/.pi/agent/install/current-version`), so there is no `npm install` step required on any machine that has Pi installed.

## Quick start

### 1. Start the daemon on `abhia` (bound to Tailscale IP)

```bash
cd ~/Code/pi-remote
./bin/pi-remote.mjs daemon --host 100.107.86.10 --port 7331
```

(Optionally set `PI_REMOTE_TOKEN=<secret>` on both sides, or run under `systemd` / `rex`.)

### 2. Connect from your MacBook (`abhi mbp`)

Make sure Pi is installed on your Mac (`pi --version`) and both repos are cloned side-by-side:

```bash
mkdir -p ~/Code && cd ~/Code
git clone https://github.com/abhi-arya1/pi-extensions.git
git clone https://github.com/abhi-arya1/pi-remote.git
cd ~/Code/pi-remote
./bin/pi-remote.mjs connect 100.107.86.10
```

You can also link `pi-remote` into your `PATH`:

```bash
ln -sf ~/Code/pi-remote/bin/pi-remote.mjs ~/.local/bin/pi-remote
pi-remote connect abhia
```

## Commands & Keybindings

| Command / Key | Action |
|---|---|
| `pi-remote daemon [--host <ip>] [--port 7331]` | Start the remote Pi RPC daemon |
| `pi-remote connect <host> [--new] [--cwd <dir>] [--session <id>]` | Attach native Pi TUI client |
| `pi-remote ls <host>` | List active sessions on the daemon |
| `pi-remote kill <host> <sessionId>` | Kill a remote session |
| `Ctrl+O` / `/tools` | Toggle expanded tool cards (uses `compact-ui.ts`) |
| `Ctrl+T` | Toggle thinking blocks |
| `Shift+Tab` | Cycle thinking level |
| `Ctrl+P` | Cycle model |
| `Esc` | Abort active remote turn |
| `Ctrl+D` / `/detach` | Detach client (remote session stays alive) |
| `/sessions` | Switch between or create remote daemon sessions |
| `/new` or `/clear` | Start a fresh Pi session on remote |
| `/compact` | Compact remote session context |
| `!<cmd>` / `!!<cmd>` | Run bash command on remote box |

## Testing

```bash
npm test
```
