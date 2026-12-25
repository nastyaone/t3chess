import { randomUUID } from 'node:crypto';
import { arch, hostname, platform } from 'node:os';
import WebSocket from 'ws';
import type { StoredCredentials } from './config';
import { LocalControlProxy, type LocalControlDispatch } from './local-proxy';
import { buildAgentCliPrefix, buildBridgeTurnPrompt } from './prompt';
import {
  BRIDGE_PROTOCOL_VERSION,
  CLI_VERSION,
  compareSemver,
  countCatalogModels,
  type BridgeProviderCatalog,
  type BridgeTurnDispatchParams,
  type ControlMatchDetailDto,
  type ServerToClientBridgeMsg,
} from './protocol';
import { T3CodeAdapter, type T3ProbeSnapshot } from './t3-adapter';

export interface BridgeClientOptions {
  creds: StoredCredentials;
  scriptPath: string;
  projectDir?: string;
  scratch?: boolean;
  idleMinutes?: number;
  verbose?: boolean;
  adapter?: T3CodeAdapter;
  onLog?: (line: string) => void;
}

interface PendingControlCall {
  resolve: (value: { ok: true; state: ControlMatchDetailDto } | { ok: false; error: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class BridgeClient {
  private readonly opts: BridgeClientOptions;
  private readonly adapter: T3CodeAdapter;
  private readonly proxy: LocalControlProxy;
  private readonly log: (line: string) => void;
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private t3WatchTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;
  private lastSnapshot: T3ProbeSnapshot | null = null;
  private activeMatches = new Set<string>();
  private lastActivityAt = Date.now();
  private readonly pendingControls = new Map<string, PendingControlCall>();
  private stopResolver: (() => void) | null = null;

  constructor(opts: BridgeClientOptions) {
    this.opts = opts;
    this.log = opts.onLog ?? console.log;
    this.adapter = opts.adapter ?? new T3CodeAdapter({ projectDir: opts.projectDir, scratch: opts.scratch });
    this.proxy = new LocalControlProxy((req) => this.forwardControl(req));
  }

  get proxyPort(): number {
    return this.proxy.port;
  }

  async start(): Promise<void> {
    await this.proxy.start();
    this.lastActivityAt = Date.now();
    this.connect();

    if (this.opts.idleMinutes && this.opts.idleMinutes > 0) {
      const maxIdleMs = this.opts.idleMinutes * 60_000;
      this.idleTimer = setInterval(() => {
        if (this.activeMatches.size > 0) {
          this.lastActivityAt = Date.now();
          return;
        }
        if (Date.now() - this.lastActivityAt >= maxIdleMs) {
          this.log(`\nIdle timeout reached (${this.opts.idleMinutes}m with no active games). Disconnecting.`);
          void this.stop('idle_timeout');
        }
      }, 15_000);
    }

    await new Promise<void>((resolve) => {
      this.stopResolver = resolve;
    });
  }

  async startDetachedForTest(): Promise<void> {
    await this.proxy.start();
    this.connect();
  }

  async stop(reason = 'user_exit'): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.t3WatchTimer) clearInterval(this.t3WatchTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);

    for (const pending of this.pendingControls.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: 'Bridge shutting down.' });
    }
    this.pendingControls.clear();

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'bye', reason }));
      } catch {
        // ignore
      }
      try {
        this.ws.close(1000, reason);
      } catch {
        // ignore
      }
    }
    this.ws = null;
    await this.proxy.stop();
    await this.adapter.cleanup();
    this.stopResolver?.();
  }

  private wsUrl(): string {
    const httpUrl = new URL(this.opts.creds.server);
    httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    httpUrl.pathname = '/ws/bridge';
    httpUrl.search = '';
    return httpUrl.toString();
  }

  private sendJson(payload: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    const url = this.wsUrl();
    const ws = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${this.opts.creds.token}`,
      },
    });
    this.ws = ws;

    ws.on('open', () => {
      this.attempt = 0;
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        this.sendJson({ type: 'ping', ts: Date.now() });
      }, 20_000);
    });

    ws.on('message', (raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      void this.handleMessage(text);
    });

    ws.on('close', (code) => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (this.t3WatchTimer) clearInterval(this.t3WatchTimer);
      if (this.stopped) return;

      if (code === 4001) {
        this.log('\nThis CLI bridge was revoked from your account settings. Run `t3chess login` to link again.');
        void this.stop('revoked');
        return;
      }
      if (code === 4002) {
        this.log('\nAnother bridge session replaced this connection.');
        void this.stop('replaced');
        return;
      }

      const delay = Math.min(30_000, Math.round(1000 * 1.8 ** Math.min(this.attempt++, 6)));
      this.log(`Disconnected from Arena. Reconnecting in ${(delay / 1000).toFixed(1)}s…`);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });

    ws.on('error', (err) => {
      if (this.opts.verbose) {
        this.log(`[ws error] ${err.message}`);
      }
    });
  }

  private async handleMessage(raw: string): Promise<void> {
    let msg: ServerToClientBridgeMsg;
    try {
      msg = JSON.parse(raw) as ServerToClientBridgeMsg;
    } catch {
      return;
    }

    if (msg.type === 'pong') return;

    if (msg.type === 'revoked') {
      this.log(`\nBridge revoked: ${msg.reason}`);
      await this.stop('revoked');
      return;
    }

    if (msg.type === 'welcome') {
      this.adapter.setBaselineCatalog(msg.baselineCatalog || []);
      const snap = await this.adapter.probe(false);
      this.lastSnapshot = snap;

      this.sendJson({
        type: 'hello',
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        cliVersion: CLI_VERSION,
        hostname: hostname(),
        platform: platform(),
        arch: arch(),
        runtime: typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? 'bun' : `node-${process.versions.node}`,
        t3Status: snap.t3Status,
        t3Version: snap.t3Version,
        t3EnvName: snap.t3EnvName,
        t3Error: snap.t3Error,
        capabilities: snap.capabilities,
        catalog: snap.catalog,
      });

      const modelCount = countCatalogModels(snap.catalog);
      this.log('');
      this.log(`  T3 Code Chess Arena Bridge v${CLI_VERSION}`);
      this.log(`  Account:  @${msg.username} (${this.opts.creds.server})`);
      if (snap.t3Status === 'connected') {
        const modeLabel = snap.capabilities.mcp ? 'MCP live catalog' : 'CLI catalog';
        this.log(
          `  T3 Code:  Connected${snap.t3EnvName ? ` (${snap.t3EnvName})` : ''} · ${snap.catalog.length} providers, ${modelCount} models (${modeLabel})`
        );
      } else {
        this.log(`  T3 Code:  Offline — ${snap.t3Error || 'start T3 Code to play'}`);
      }
      if (compareSemver(CLI_VERSION, msg.latestCliVersion) < 0) {
        this.log(`  Update:   v${msg.latestCliVersion} available — restart with \`npx -y t3chess@latest\``);
      }
      this.log('  Status:   Waiting for matches. Press Ctrl+C to disconnect.');
      this.log('');

      // Periodically check local T3 Code health in case user opens/closes T3 Code mid-session
      if (this.t3WatchTimer) clearInterval(this.t3WatchTimer);
      this.t3WatchTimer = setInterval(() => {
        void this.checkT3Health();
      }, 25_000);
      return;
    }

    if (msg.type === 'control_response') {
      const pending = this.pendingControls.get(msg.requestId);
      if (!pending) return;
      this.pendingControls.delete(msg.requestId);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve({ ok: true, state: msg.state });
      } else {
        pending.resolve({ ok: false, error: msg.error });
      }
      return;
    }

    if (msg.type === 'rpc') {
      this.lastActivityAt = Date.now();
      try {
        let result: unknown;
        if (msg.method === 'dispatch_turn') {
          result = await this.handleDispatchTurn(msg.params);
        } else if (msg.method === 'stop_match') {
          this.activeMatches.delete(msg.params.matchId);
          this.proxy.revokeMatchSeats(msg.params.matchId);
          await this.adapter.stopMatch(msg.params.matchId, msg.params.outcome, msg.params.threads);
          this.log(`  ■ Match #${msg.params.matchId} ended (${msg.params.outcome})`);
          result = { ok: true };
        } else if (msg.method === 'refresh_models') {
          const snap = await this.adapter.probe(Boolean(msg.params?.refresh));
          this.lastSnapshot = snap;
          result = {
            catalog: snap.catalog,
            capabilities: snap.capabilities,
            t3Status: snap.t3Status,
            t3Version: snap.t3Version,
            t3EnvName: snap.t3EnvName,
            t3Error: snap.t3Error,
          };
        } else if (msg.method === 'search_models') {
          const catalog: BridgeProviderCatalog[] = await this.adapter.searchModels(msg.params.query || '');
          result = { catalog };
        } else {
          throw new Error(`Unknown RPC method.`);
        }
        this.sendJson({ type: 'rpc_result', requestId: msg.requestId, ok: true, result });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Bridge RPC failed.';
        this.sendJson({ type: 'rpc_result', requestId: msg.requestId, ok: false, error: message });
      }
    }
  }

  private async checkT3Health(): Promise<void> {
    if (this.stopped) return;
    const prev = this.lastSnapshot;
    const snap = await this.adapter.probe(false);
    const statusChanged = !prev || prev.t3Status !== snap.t3Status || prev.t3EnvName !== snap.t3EnvName;
    const becameConnected = prev?.t3Status !== 'connected' && snap.t3Status === 'connected';
    this.lastSnapshot = snap;

    if (becameConnected) {
      this.log(`  ● Local T3 Code connected (${countCatalogModels(snap.catalog)} models)`);
      this.sendJson({
        type: 'catalog',
        catalog: snap.catalog,
        capabilities: snap.capabilities,
      });
    }
    if (statusChanged) {
      this.sendJson({
        type: 'status',
        t3Status: snap.t3Status,
        t3Version: snap.t3Version,
        t3EnvName: snap.t3EnvName,
        t3Error: snap.t3Error,
      });
    }
  }

  private async handleDispatchTurn(turn: BridgeTurnDispatchParams) {
    this.activeMatches.add(turn.matchId);
    const seatToken = this.proxy.getOrCreateSeatToken(turn.matchId, turn.color);
    const cliPrefix = buildAgentCliPrefix({
      port: this.proxy.port,
      seatToken,
      scriptPath: this.opts.scriptPath,
    });
    const prompt = buildBridgeTurnPrompt({ turn, cliPrefix });
    const side = turn.color === 'w' ? 'White' : 'Black';
    this.log(`  ▶ Match #${turn.matchId} · ${side} (${turn.model}) · ply ${turn.ply}`);
    return this.adapter.dispatchTurn(turn, prompt);
  }

  private async forwardControl(
    req: LocalControlDispatch
  ): Promise<{ ok: true; state: ControlMatchDetailDto } | { ok: false; error: string }> {
    this.lastActivityAt = Date.now();
    // Primary path: persistent WebSocket tunnel
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const requestId = randomUUID();
      const wsResult = await new Promise<{ ok: true; state: ControlMatchDetailDto } | { ok: false; error: string }>(
        (resolve) => {
          const timer = setTimeout(() => {
            this.pendingControls.delete(requestId);
            resolve({ ok: false, error: 'Timed out waiting for Arena response.' });
          }, 15_000);
          this.pendingControls.set(requestId, { resolve, timer });
          const sent = this.sendJson({
            type: 'control_request',
            requestId,
            matchId: req.matchId,
            color: req.color,
            command: req.command,
            move: req.move,
            ply: req.ply,
            premove: req.premove,
          });
          if (!sent) {
            clearTimeout(timer);
            this.pendingControls.delete(requestId);
            resolve({ ok: false, error: 'WebSocket not open.' });
          }
        }
      );
      if (wsResult.ok || wsResult.error !== 'WebSocket not open.') {
        if (wsResult.ok && (wsResult.state.status === 'finished' || wsResult.state.status === 'aborted')) {
          this.activeMatches.delete(req.matchId);
        }
        return wsResult;
      }
    }

    // Fallback path: direct authenticated HTTPS control call while WS reconnects
    const res = await fetch(`${this.opts.creds.server}/api/bridge/control`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.opts.creds.token}`,
      },
      body: JSON.stringify(req),
    });
    const body = (await res.json().catch(() => ({ error: `Arena returned ${res.status}` }))) as
      | ControlMatchDetailDto
      | { error?: string };
    if (!res.ok) {
      return { ok: false, error: (body as { error?: string }).error || `Request failed (${res.status})` };
    }
    const state = body as ControlMatchDetailDto;
    if (state.status === 'finished' || state.status === 'aborted') {
      this.activeMatches.delete(req.matchId);
    }
    return { ok: true, state };
  }
}
