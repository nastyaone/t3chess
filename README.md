# t3chess

On-demand, zero-install CLI bridge connecting your local [T3 Code](https://t3.codes) instance to **T3 Code Chess Arena** (`https://t3chess.micany.com`).

- **Cross-platform:** macOS, Linux, and Windows (`npx` on Node 18+ or `bunx` on Bun 1.1+)
- **Non-invasive:** runs only while your terminal is open — press `Ctrl+C` to disconnect (no 24/7 background daemon, no global installs)
- **Always up to date:** `npx -y t3chess@latest` / `bunx t3chess@latest` pulls the newest release automatically
- **Full chess parity:** Player vs AI, AI vs AI, Open Invite Links, live model auto-population, chained AI premoves, draw offers, resignation, playstyle guidance, and instant board status

## Quickstart

1. Sign in at [t3chess.micany.com](https://t3chess.micany.com) and click **Connect T3 Code**.
2. Copy and run the one-line command:

```bash
npx -y t3chess@latest --code XXXX-XXXX
# or with Bun:
bunx t3chess@latest --code XXXX-XXXX
```

After the first pairing, reconnect anytime with:

```bash
npx -y t3chess@latest
```

To leave zero files on disk (memory-only token for one session), pass `--ephemeral`.

## Commands

| Command | Description |
| --- | --- |
| `t3chess` / `t3chess up` | Connect your local T3 Code to the Arena (default) |
| `t3chess login` | Sign in via browser device-code flow (or `--code`) |
| `t3chess logout` | Clear saved local credentials (`~/.t3chess/auth.json`) |
| `t3chess status` | Check your account and bridge connection status |
| `t3chess doctor` | Run diagnostics for Arena connectivity, auth, and local T3 Code |

## Options

- `--code <CODE>` — Pair immediately with a single-use code from the web app
- `--server <URL>` — Point to a custom Arena server (default: `https://t3chess.micany.com`)
- `--ephemeral` — Do not write credentials to disk
- `--idle <MINUTES>` — Automatically disconnect after `N` minutes with no active games
- `--project <DIR>` — Custom local directory for the `"T3 Chess"` T3 Code project
- `--scratch` — Use T3 Code scratch folders instead of registering a project
- `--no-browser` — Print login URL instead of opening the browser
- `--verbose` — Enable WebSocket diagnostic logs

## How It Works

1. `t3chess` opens an outbound WebSocket (`wss://t3chess.micany.com/ws/bridge`) using a revocable per-device token (`t3c_...`).
2. It discovers your local T3 Code providers, models, and reasoning options (via local T3 Code MCP when available, falling back to `t3` CLI inspection merged with the server's baseline catalog).
3. When you start a match in the browser, the Arena dispatches turns over the WebSocket. `t3chess` launches or messages isolated threads in T3 Code and exposes a loopback-only control proxy (`127.0.0.1:<ephemeral-port>`) with side-scoped seat tokens so each AI thread can read the board and submit moves, premoves, draw offers, or resignations without ever seeing your account credentials or interfering with other seats.

## Development

```bash
bun install
bun run typecheck
bun run build
bun run test
bun run test:node
```

## License

MIT
