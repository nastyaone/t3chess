import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureWorkspaceDir } from './config';
import type {
  BridgeCapabilities,
  BridgeProviderCatalog,
  BridgeT3Status,
  BridgeTurnDispatchParams,
  BridgeTurnDispatchResult,
  ReasoningOption,
} from './protocol';

const execFileAsync = promisify(execFile);

const REASONING_OPTION_PRIORITY = ['reasoningEffort', 'effort', 'thought_level', 'thinking', 'variant'];

export interface T3ProbeSnapshot {
  t3Status: BridgeT3Status;
  t3Version: string | null;
  t3EnvName: string | null;
  t3Error: string | null;
  capabilities: BridgeCapabilities;
  catalog: BridgeProviderCatalog[];
}

interface McpCapabilitiesResponse {
  providers?: Array<{
    providerInstanceId?: string;
    driverKind?: string;
    displayName?: string;
    canRunChildTask?: boolean;
    omittedModels?: number;
    models?: Array<{
      id?: string;
      label?: string;
      options?: Array<{
        id?: string;
        values?: Array<string | boolean>;
        default?: string | boolean;
      }>;
    }>;
  }>;
}

interface T3ThreadListItem {
  threadId?: string;
  projectId?: string;
  title?: string;
  providerInstanceId?: string;
  model?: string;
  settled?: boolean;
}

export function normalizeCapabilitiesPayload(
  payload: McpCapabilitiesResponse,
  source: 'mcp' = 'mcp',
  baseline?: ReadonlyArray<BridgeProviderCatalog>
): BridgeProviderCatalog[] {
  const baselineLabels = new Map<string, string>();
  if (baseline) {
    for (const bg of baseline) {
      for (const [id, label] of Object.entries(bg.models)) {
        if (!baselineLabels.has(id)) baselineLabels.set(id, label);
      }
    }
  }
  const groups: BridgeProviderCatalog[] = [];
  for (const prov of payload.providers || []) {
    if (!prov.providerInstanceId || prov.canRunChildTask === false) continue;
    const models: Record<string, string> = {};
    const reasoning: Record<string, ReasoningOption> = {};
    for (const m of prov.models || []) {
      if (!m.id) continue;
      models[m.id] = m.label?.trim() || baselineLabels.get(m.id) || m.id;
      if (Array.isArray(m.options) && m.options.length > 0) {
        const picked =
          REASONING_OPTION_PRIORITY.map((key) => m.options!.find((o) => o.id === key)).find(Boolean) ||
          m.options.find((o) => o.id && Array.isArray(o.values) && o.values.length > 0);
        if (picked?.id && Array.isArray(picked.values) && picked.values.length > 0) {
          reasoning[m.id] = {
            id: picked.id,
            values: picked.values,
            default: picked.default ?? picked.values[0],
          };
        }
      }
    }
    if (Object.keys(models).length === 0) continue;
    groups.push({
      provider: prov.providerInstanceId,
      driverKind: prov.driverKind,
      name: prov.displayName?.trim() || prov.providerInstanceId,
      models,
      reasoning,
      omittedModels: typeof prov.omittedModels === 'number' && prov.omittedModels > 0 ? prov.omittedModels : undefined,
      source,
    });
  }
  return groups;
}

export function mergeObservedThreadsWithBaseline(
  observed: Array<{
    provider: string;
    model: string;
    option?: { id: string; value: string | boolean };
  }>,
  baseline: ReadonlyArray<BridgeProviderCatalog>
): BridgeProviderCatalog[] {
  const baselineByProvider = new Map<string, BridgeProviderCatalog>();
  for (const g of baseline) {
    baselineByProvider.set(g.provider, {
      ...g,
      models: { ...g.models },
      reasoning: { ...g.reasoning },
      source: 'baseline',
    });
  }

  const activeProviders = new Set<string>();
  const result = new Map<string, BridgeProviderCatalog>();

  const cloneGroup = (g: BridgeProviderCatalog, source: 'threads' | 'baseline'): BridgeProviderCatalog => ({
    ...g,
    models: { ...g.models },
    reasoning: { ...g.reasoning },
    source,
  });

  for (const item of observed) {
    if (!item.provider || !item.model) continue;
    activeProviders.add(item.provider);
    let group = result.get(item.provider);
    if (!group) {
      const matched = baselineByProvider.get(item.provider);
      group = matched
        ? cloneGroup(matched, 'threads')
        : {
            provider: item.provider,
            name: item.provider,
            models: {},
            reasoning: {},
            source: 'threads',
          };
      result.set(item.provider, group);
    }
    if (!Object.hasOwn(group.models, item.model)) {
      group.models[item.model] = item.model;
    }
    if (item.option && !group.reasoning[item.model]) {
      group.reasoning[item.model] = {
        id: item.option.id,
        values: [item.option.value],
        default: item.option.value,
      };
    }
  }

  // Append remaining baseline providers so users can pick any configured model even before first thread
  for (const g of baseline) {
    if (!result.has(g.provider)) {
      result.set(g.provider, cloneGroup(g, 'baseline'));
    }
  }

  return Array.from(result.values()).sort((a, b) => {
    const aObs = activeProviders.has(a.provider) ? 0 : 1;
    const bObs = activeProviders.has(b.provider) ? 0 : 1;
    return aObs - bObs;
  });
}

export function quoteWinCmdArg(arg: string): string {
  if (arg === '') return '""';
  // Quote arguments containing whitespace or cmd.exe metacharacters.
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  // Double-quote for cmd.exe / CRT parsing and double embedded backslashes before quotes.
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

function runProcess(
  command: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    const spawnCmd = useShell ? quoteWinCmdArg(command) : command;
    const spawnArgs = useShell ? args.map(quoteWinCmdArg) : args;
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: options?.cwd,
      env: options?.env ?? process.env,
      shell: useShell,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = options?.timeoutMs
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new Error(`Command timed out: ${command} ${args.slice(0, 3).join(' ')}`));
        }, options.timeoutMs)
      : null;

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const msg = (stderr || stdout || `Exited with code ${code}`).trim();
        reject(new Error(msg));
      }
    });

    if (options?.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

async function resolveT3Binary(): Promise<string> {
  if (process.env.T3_CLI_BIN) return process.env.T3_CLI_BIN;
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('where', ['t3'], { timeout: 5000, windowsHide: true });
      const first = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (first) return first;
    } catch {
      // fall through
    }
  }
  return 't3';
}

function unwrapMcpResult<T>(raw: unknown, toolName: string): T {
  if (!raw || typeof raw !== 'object') {
    return raw as T;
  }
  const obj = raw as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
  if (obj.isError) {
    const errText =
      obj.content?.find((c) => typeof c.text === 'string')?.text ||
      (obj.structuredContent ? JSON.stringify(obj.structuredContent) : `MCP tool ${toolName} failed.`);
    throw new Error(errText);
  }
  if (obj.structuredContent !== undefined) {
    return obj.structuredContent as T;
  }
  if (Array.isArray(obj.content)) {
    const textItem = obj.content.find((c) => typeof c.text === 'string' && c.text.trim().length > 0);
    if (textItem?.text) {
      return JSON.parse(textItem.text) as T;
    }
    return {} as T;
  }
  return raw as T;
}

export class T3CodeAdapter {
  private readonly customProjectDir?: string;
  private readonly scratchMode: boolean;
  private t3Bin: string | null = null;
  private projectId: string | null = null;
  private baselineCatalog: BridgeProviderCatalog[] = [];
  private localMcpUrl: string | null = null;
  private localMcpToken: string | null = null;
  private localMcpSessionId: string | null = null;
  private issuedT3AuthSessionId: string | null = null;
  private mcpRpcId = 1;

  constructor(options?: { projectDir?: string; scratch?: boolean }) {
    this.customProjectDir = options?.projectDir;
    this.scratchMode = Boolean(options?.scratch);
  }

  setBaselineCatalog(catalog: BridgeProviderCatalog[]): void {
    this.baselineCatalog = catalog;
  }

  private async bin(): Promise<string> {
    if (!this.t3Bin) {
      this.t3Bin = await resolveT3Binary();
    }
    return this.t3Bin;
  }

  private async runT3(args: string[], options?: { stdin?: string; timeoutMs?: number; cwd?: string }) {
    const bin = await this.bin();
    return runProcess(bin, args, {
      timeoutMs: options?.timeoutMs ?? 15_000,
      stdin: options?.stdin,
      cwd: options?.cwd,
    });
  }

  private hasAcpMcpHelper(): boolean {
    return Boolean(process.env.T3_ACP_MCP_NODE);
  }

  private async callAcpMcp<T>(toolName: string, args: Record<string, unknown>): Promise<T> {
    const nodeBin = process.env.T3_ACP_MCP_NODE!;
    const entry = process.env.T3_ACP_MCP_ENTRYPOINT;
    const cliArgs = [...(entry ? [entry] : []), 'acp-mcp-call', toolName, JSON.stringify(args)];
    const { stdout } = await runProcess(nodeBin, cliArgs, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeoutMs: 20_000,
    });
    return unwrapMcpResult<T>(JSON.parse(stdout), toolName);
  }

  private async ensureLocalMcp(): Promise<boolean> {
    if (this.hasAcpMcpHelper()) return true;
    if (this.localMcpUrl && this.localMcpToken) return true;

    const envToken = process.env.T3_MCP_TOKEN;
    try {
      const { stdout } = await this.runT3(['mcp', 'url', '--json'], { timeoutMs: 8000 });
      const info = JSON.parse(stdout) as { url?: string; connect?: boolean };
      if (!info.url) return false;
      // Only try local bearer auth against loopback URLs unless user provided T3_MCP_TOKEN explicitly
      const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(info.url);
      if (!isLoopback && !envToken) return false;

      let token = envToken || '';
      if (!token) {
        const issuedRaw = await this.runT3(
          [
            'auth',
            'session',
            'issue',
            '--scope',
            'orchestration:read',
            '--scope',
            'orchestration:operate',
            '--ttl',
            '12h',
            '--label',
            't3chess',
            '--json',
          ],
          { timeoutMs: 8000 }
        );
        const issued = JSON.parse(issuedRaw.stdout) as { token?: string; sessionId?: string };
        if (!issued.token) return false;
        token = issued.token;
        this.issuedT3AuthSessionId = issued.sessionId || null;
      }

      const initRes = await fetch(info.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.mcpRpcId++,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 't3chess', version: '0.1.0' },
          },
        }),
      });
      if (!initRes.ok) {
        await this.revokeLocalMcpSession();
        return false;
      }
      this.localMcpUrl = info.url;
      this.localMcpToken = token;
      this.localMcpSessionId = initRes.headers.get('mcp-session-id');

      await fetch(info.url, {
        method: 'POST',
        headers: this.localMcpHeaders(),
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }).catch(() => {});
      return true;
    } catch {
      await this.revokeLocalMcpSession();
      return false;
    }
  }

  private localMcpHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.localMcpToken ? { Authorization: `Bearer ${this.localMcpToken}` } : {}),
      ...(this.localMcpSessionId ? { 'mcp-session-id': this.localMcpSessionId } : {}),
    };
  }

  private async callMcpTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    if (this.hasAcpMcpHelper()) {
      return this.callAcpMcp<T>(name, args);
    }
    if (!this.localMcpUrl) {
      throw new Error('Local T3 MCP not connected.');
    }
    const res = await fetch(this.localMcpUrl, {
      method: 'POST',
      headers: this.localMcpHeaders(),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.mcpRpcId++,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    if (!res.ok) {
      throw new Error(`T3 MCP call ${name} failed (${res.status}).`);
    }
    const ct = res.headers.get('content-type') || '';
    const text = await res.text();
    let rpc: { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } };
    if (ct.includes('text/event-stream')) {
      const dataLines = text
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      rpc = JSON.parse(dataLines[dataLines.length - 1] || '{}');
    } else {
      rpc = JSON.parse(text);
    }
    if (rpc.error) throw new Error(rpc.error.message || `MCP error in ${name}`);
    return unwrapMcpResult<T>(rpc.result ?? {}, name);
  }

  private async revokeLocalMcpSession(): Promise<void> {
    const sid = this.issuedT3AuthSessionId;
    this.issuedT3AuthSessionId = null;
    this.localMcpUrl = null;
    this.localMcpToken = null;
    this.localMcpSessionId = null;
    if (sid) {
      await this.runT3(['auth', 'session', 'revoke', sid], { timeoutMs: 5000 }).catch(() => {});
    }
  }

  async cleanup(): Promise<void> {
    await this.revokeLocalMcpSession();
  }

  async probe(refresh = false): Promise<T3ProbeSnapshot> {
    let t3Version: string | null = null;
    let t3EnvName: string | null = null;

    try {
      const vRes = await this.runT3(['--version'], { timeoutMs: 5000 });
      t3Version = vRes.stdout.trim() || null;
    } catch {
      return {
        t3Status: 'disconnected',
        t3Version: null,
        t3EnvName: null,
        t3Error: 'The `t3` CLI was not found in PATH. Install or open T3 Code first.',
        capabilities: { mcp: false, liveSearch: false },
        catalog: [],
      };
    }

    try {
      const envRes = await this.runT3(['environment', 'name'], { timeoutMs: 5000 });
      t3EnvName = envRes.stdout.trim() || null;
    } catch {
      // optional
    }

    // Layer 1: Live T3 Code MCP (`orchestrator_capabilities`)
    const mcpReady = await this.ensureLocalMcp();
    if (mcpReady) {
      try {
        const cap = await this.callMcpTool<McpCapabilitiesResponse>(
          'orchestrator_capabilities',
          refresh ? { refresh: true } : {}
        );
        const catalog = normalizeCapabilitiesPayload(cap, 'mcp', this.baselineCatalog);
        return {
          t3Status: 'connected',
          t3Version,
          t3EnvName,
          t3Error: null,
          capabilities: { mcp: true, liveSearch: true },
          catalog,
        };
      } catch {
        // Fall back cleanly to Layer 2 (`t3` CLI)
      }
    }

    // Layer 2: Verify running T3 Code server via `t3 thread list --json` + inspect recent configs
    try {
      const workspaceDir = this.scratchMode ? undefined : ensureWorkspaceDir(this.customProjectDir);
      const listArgs = ['thread', 'list', '--json'];
      let threads: T3ThreadListItem[] = [];
      try {
        const listRes = await this.runT3(listArgs, { cwd: workspaceDir, timeoutMs: 10_000 });
        const parsed = JSON.parse(listRes.stdout);
        if (Array.isArray(parsed)) threads = parsed as T3ThreadListItem[];
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // If workspace isn't a registered project yet, try ensuring project and re-checking
        if (!this.scratchMode && workspaceDir && /project|not found|no project/i.test(msg)) {
          await this.ensureChessProject().catch(() => {});
          const retry = await this.runT3(['thread', 'list', '--json', '--project', workspaceDir], {
            cwd: workspaceDir,
            timeoutMs: 10_000,
          });
          const parsed = JSON.parse(retry.stdout);
          if (Array.isArray(parsed)) threads = parsed as T3ThreadListItem[];
        } else {
          throw err;
        }
      }

      const seenPairs = new Set<string>();
      const observed: Array<{
        provider: string;
        model: string;
        option?: { id: string; value: string | boolean };
      }> = [];

      const toInspect: T3ThreadListItem[] = [];
      for (const t of threads) {
        if (!t.providerInstanceId || !t.model) continue;
        const key = `${t.providerInstanceId}::${t.model}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        toInspect.push(t);
        if (toInspect.length >= 10) break;
      }

      for (const t of toInspect) {
        let option: { id: string; value: string | boolean } | undefined;
        if (t.threadId) {
          try {
            const cfgRes = await this.runT3(['thread', 'configure', '--json', t.threadId], { timeoutMs: 4000 });
            const cfg = JSON.parse(cfgRes.stdout) as {
              options?: Array<{ id?: string; value?: string | boolean }>;
            };
            const firstOpt =
              REASONING_OPTION_PRIORITY.map((id) => cfg.options?.find((o) => o.id === id)).find(Boolean) ||
              cfg.options?.[0];
            if (firstOpt?.id && (typeof firstOpt.value === 'string' || typeof firstOpt.value === 'boolean')) {
              option = { id: firstOpt.id, value: firstOpt.value };
            }
          } catch {
            // optional
          }
        }
        observed.push({
          provider: t.providerInstanceId!,
          model: t.model!,
          option,
        });
      }

      const catalog = mergeObservedThreadsWithBaseline(observed, this.baselineCatalog);
      return {
        t3Status: 'connected',
        t3Version,
        t3EnvName,
        t3Error: null,
        capabilities: { mcp: false, liveSearch: false },
        catalog,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Local T3 Code server is not responding.';
      return {
        t3Status: 'disconnected',
        t3Version,
        t3EnvName,
        t3Error: `T3 Code server is not reachable (${message.slice(0, 140)}). Open T3 Code or run \`t3 up\`.`,
        capabilities: { mcp: false, liveSearch: false },
        catalog: [],
      };
    }
  }

  async searchModels(query: string): Promise<BridgeProviderCatalog[]> {
    const clean = query.trim();
    if (!clean) return [];
    const mcpReady = await this.ensureLocalMcp();
    if (!mcpReady) return [];
    try {
      const cap = await this.callMcpTool<McpCapabilitiesResponse>('orchestrator_capabilities', { search: clean });
      return normalizeCapabilitiesPayload(cap, 'mcp', this.baselineCatalog);
    } catch {
      return [];
    }
  }

  private async ensureChessProject(): Promise<string> {
    if (this.projectId) return this.projectId;
    const workspaceDir = ensureWorkspaceDir(this.customProjectDir);

    if (await this.ensureLocalMcp()) {
      try {
        const listed = await this.callMcpTool<{ projects?: Array<{ id?: string; projectId?: string; workspaceRoot?: string; title?: string }> }>(
          't3_project_list',
          { limit: 100 }
        );
        const match = (listed.projects || []).find(
          (p) => p.workspaceRoot === workspaceDir || p.title === 'T3 Chess'
        );
        const existingId = match?.projectId || match?.id;
        if (existingId) {
          this.projectId = existingId;
          return existingId;
        }
        const created = await this.callMcpTool<{ id?: string; projectId?: string }>('t3_project_create', {
          title: 'T3 Chess',
          workspaceRoot: workspaceDir,
          createWorkspaceRootIfMissing: true,
        });
        const newId = created.projectId || created.id;
        if (newId) {
          this.projectId = newId;
          return newId;
        }
      } catch {
        // fall through to CLI project add
      }
    }

    try {
      await this.runT3(['project', 'add', '--title', 'T3 Chess', workspaceDir], { timeoutMs: 10_000 });
    } catch {
      // Already registered is fine
    }
    this.projectId = workspaceDir;
    return workspaceDir;
  }

  async dispatchTurn(turn: BridgeTurnDispatchParams, prompt: string): Promise<BridgeTurnDispatchResult> {
    const mcpReady = await this.ensureLocalMcp();

    if (mcpReady) {
      try {
        if (!turn.threadId) {
          const launchArgs: Record<string, unknown> = {
            title: turn.title,
            modelSelection: {
              instanceId: turn.provider,
              model: turn.model,
              ...(Object.keys(turn.options).length > 0 ? { options: turn.options } : {}),
            },
            runtimeMode: 'auto',
            interactionMode: 'default',
            message: prompt,
          };
          if (this.scratchMode) {
            launchArgs.scratch = true;
          } else {
            launchArgs.projectId = await this.ensureChessProject();
          }
          const launched = await this.callMcpTool<{ threadId?: string; link?: string }>('t3_thread_launch', launchArgs);
          if (!launched.threadId) throw new Error('T3 Code did not return a threadId.');
          return { threadId: launched.threadId, threadLink: launched.link ?? null };
        }

        await this.callMcpTool('t3_thread_send', {
          threadId: turn.threadId,
          message: prompt,
          mode: 'auto',
        });
        return { threadId: turn.threadId };
      } catch {
        // Fall back to `t3` CLI if MCP launch/send fails
      }
    }

    // CLI path: pipes prompt via stdin (`-`) for 100% cross-platform safety on macOS/Linux/Windows
    if (!turn.threadId) {
      const projectRef = await this.ensureChessProject();
      const args = [
        'thread',
        'start',
        '--json',
        '--provider',
        turn.provider,
        '--model',
        turn.model,
      ];
      for (const [key, val] of Object.entries(turn.options)) {
        args.push('--option', `${key}=${String(val)}`);
      }
      args.push('--title', turn.title, projectRef, '-');

      const { stdout } = await this.runT3(args, { stdin: prompt, timeoutMs: 35_000 });
      const started = JSON.parse(stdout) as { threadId?: string; link?: string };
      if (!started.threadId) throw new Error('T3 Code CLI did not return a threadId.');
      return { threadId: started.threadId, threadLink: started.link ?? null };
    }

    await this.runT3(['thread', 'send', '--json', turn.threadId, '-'], {
      stdin: prompt,
      timeoutMs: 25_000,
    });
    return { threadId: turn.threadId };
  }

  async stopMatch(matchId: string, outcome: string, threads: Array<{ color: 'w' | 'b'; threadId: string | null }>): Promise<void> {
    const ids = threads.map((t) => t.threadId).filter((id): id is string => Boolean(id));
    if (ids.length === 0) return;

    const mcpReady = await this.ensureLocalMcp();
    for (const threadId of ids) {
      if (mcpReady) {
        await this.callMcpTool('t3_thread_interrupt', {
          threadId,
          reason: `T3 Chess match ${matchId} ended (${outcome}).`,
          stop: true,
        }).catch(() => {});
        await this.callMcpTool('t3_thread_organize', {
          threadId,
          action: 'settle',
        }).catch(() => {});
      } else {
        const notice =
          `T3 Chess game ${matchId} has ended (${outcome}). ` +
          `Stop immediately, do not run any further chess commands or submit moves, ` +
          `and settle this thread now by calling t3_thread_organize with action "settle".`;
        await this.runT3(['thread', 'send', '--json', threadId, '-'], {
          stdin: notice,
          timeoutMs: 10_000,
        }).catch(() => {});
      }
    }
  }
}
