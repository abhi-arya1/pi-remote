# pi-remote

Low-latency remote TUI + headless daemon for [Pi](https://pi.dev), built directly on Pi's native `@earendil-works/pi-tui` + `@earendil-works/pi-coding-agent` components and colocated with [`abhi-arya1/pi-extensions`](https://github.com/abhi-arya1/pi-extensions).

Typing, scrolling, and rendering happen locally at **0ms latency** on your laptop while the agent loop, tools, MCP servers, and sessions stay on your remote box (`abhia`) over Tailscale.

## Zero-git-clone Install (MacBook / Client)

If the daemon is already running on `abhia` (`100.107.86.10:7331`), install on your Mac with a single command — **no `git clone`, no `npm install`, no `pi-extensions` clone needed**:

```bash
curl -fsSL http://100.107.86.10:7331/install.sh | bash
```

This installs `pi-remote` into `~/.local/bin/pi-remote`, caches `clean-dark.json` and `compact-ui.ts` straight from the daemon (falling back to sibling `../pi-extensions` if present), and saves `100.107.86.10:7331` as your default host.

Then just run:
```bash
pi-remote
```

Update anytime with:
```bash
pi-remote update
```

## Host Setup (`abhia`)

Run persistently as a `systemd --user` service (auto-detects Tailscale IP and symlinks `~/.local/bin/pi-remote`):

```bash
./bin/pi-remote.mjs service install
```

Or run in the foreground:
```bash
pi-remote daemon --host 100.107.86.10 --port 7331 --cwd /home/abhia
```

## Commands

| Command | Description |
| --- | --- |
| `pi-remote` | Connect to saved `defaultHost` (or `PI_REMOTE_HOST` / `abhia`) |
| `pi-remote <host>` | Connect to a specific host/IP |
| `pi-remote --new --cwd ~/Code/app` | Create & attach a new remote session in a directory |
| `pi-remote ls` | List active remote sessions |
| `pi-remote kill <sessionId>` | Terminate a remote session |
| `pi-remote config [set defaultHost <h>]` | View/set `~/.config/pi-remote/config.json` |
| `pi-remote update` | Pull latest bundle + UI assets from the daemon |
| `pi-remote service install\|status\|logs\|restart` | Manage Linux `systemd --user` daemon |

## Keybindings & Slash Commands

| Key / Command | Action |
| --- | --- |
| `Ctrl+O` / `/tools` | Toggle expanded tool output (`compact-ui.ts`) |
| `Ctrl+T` | Toggle thinking blocks |
| `Shift+Tab` | Cycle thinking level |
| `Ctrl+P` | Cycle model |
| `Esc` | Abort current generation |
| `Ctrl+D` / `/detach` | Detach (leaves remote Pi session running) |
| `/sessions` | Switch between or create remote sessions |
| `/new` / `/clear` | Start a fresh session |
| `/compact` | Compact remote context |
| `!<cmd>` | Run a bash command on the remote host |

## How it stays zero-install

`bin/pi-remote.mjs` uses Node's `module.registerHooks` to resolve `@earendil-works/*`, `ws`, and `jiti` directly from Pi's managed `~/.pi/agent/install/current-version` release — no `node_modules` folder or symlink needed.

## Tests

```bash
npm test
```
