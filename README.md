# pi-remote

Low-latency remote TUI + headless WebSocket daemon for the [Pi](https://pi.dev) coding agent.

Docs & install: **https://abhi-arya1.github.io/pi-remote**

## Install (no `git clone` or `npm install`)

```bash
curl -fsSL https://abhi-arya1.github.io/pi-remote/install.sh | bash
```

Requires Node >= 22.19 and Pi installed locally (`pi-remote` reuses Pi's managed packages via `module.registerHooks` and caches UI extensions from [`abhi-arya1/pi-extensions`](https://github.com/abhi-arya1/pi-extensions)).

## Quick Start

On your remote machine:
```bash
pi-remote daemon --host $(tailscale ip -4) --port 7331
# or install as a persistent systemd user service on Linux:
pi-remote service install
```

On your laptop:
```bash
pi-remote connect <remote-host>
# optional: save a default host so `pi-remote` works with no arguments
pi-remote config set defaultHost <remote-host>:7331
```

## What's wired from `pi-extensions`

- **Client-side:** `themes/clean-dark.json`, `extensions/compact-ui.ts` (compact tool cards + thinking/user transforms), and `lib/tui-turbo-core.ts` (prefix-reusing `Container.render()`, O(log N) mouse hit-testing, `TuiMainScreen` diff fast-paths, `TuiAltScreen`/`ScrollView` virtual resize, incremental `AltScreenSearchIndex`).
- **Daemon-side:** Every non-UI extension installed in Pi (`optchat-session`, `bash-plus`, `automations`, `secrets`, `tla`, `mcp-skills`, `autonomy`, `self-reload`, etc.) runs natively inside `pi --mode rpc` on the remote host.

## Test

```bash
npm test
```
