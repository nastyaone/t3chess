export const BRIDGE_PROTOCOL_VERSION = 1;
export const CLI_VERSION = '0.1.0';
export const DEFAULT_SERVER_ORIGIN = 'https://t3chess.micany.com';

export type BridgeT3Status = 'connected' | 'disconnected' | 'error';

export interface ReasoningOption {
  id: string;
  values: Array<string | boolean>;
  default: string | boolean;
}

export interface BridgeCapabilities {
  mcp: boolean;
  liveSearch: boolean;
}

export interface BridgeProviderCatalog {
  provider: string;
  driverKind?: string;
  name: string;
  models: Record<string, string>;
  reasoning: Record<string, ReasoningOption>;
  omittedModels?: number;
  source?: 'mcp' | 'threads' | 'baseline';
}

export interface BridgeTurnDispatchParams {
  matchId: string;
  color: 'w' | 'b';
  ply: number;
  generation: number;
  isFirstTurn: boolean;
  threadId: string | null;
  title: string;
  provider: string;
  model: string;
  options: Record<string, string | boolean>;
  notice: string;
  fen: string;
  moves: string[];
  legalMoves: string[];
  drawOfferColor: 'w' | 'b' | null;
  aiPremoves: boolean;
  aiGuidance: string | null;
}

export interface BridgeTurnDispatchResult {
  threadId: string;
  threadLink?: string | null;
}

export interface BridgeStopMatchParams {
  matchId: string;
  outcome: string;
  threads: Array<{ color: 'w' | 'b'; threadId: string | null }>;
}

export interface BridgeRefreshModelsParams {
  refresh?: boolean;
}

export interface BridgeRefreshModelsResult {
  catalog: BridgeProviderCatalog[];
  capabilities?: BridgeCapabilities;
  t3Status?: BridgeT3Status;
  t3Version?: string | null;
  t3EnvName?: string | null;
  t3Error?: string | null;
}

export interface BridgeSearchModelsParams {
  query: string;
}

export interface BridgeSearchModelsResult {
  catalog: BridgeProviderCatalog[];
}

export type BridgeControlCommand = 'status' | 'play' | 'offer' | 'accept' | 'decline' | 'resign';

export interface ControlMoveDto {
  ply: number;
  color: 'w' | 'b';
  san: string;
  uci: string;
  from: string;
  to: string;
  piece: string;
  captured: string | null;
  promotion: string | null;
  fenAfter: string;
}

export interface ControlMatchDetailDto {
  id: string;
  mode: 'player_vs_ai' | 'ai_vs_ai';
  title: string | null;
  status: 'ready' | 'active' | 'finished' | 'aborted';
  fen: string;
  ply: number;
  turn: 'w' | 'b';
  inCheck: boolean;
  result: string | null;
  resultReason: string | null;
  score: string;
  winnerColor: 'w' | 'b' | null;
  drawOfferColor: 'w' | 'b' | null;
  drawDeclinedAtPly: number | null;
  drawOffersUsed: Record<'w' | 'b', boolean>;
  aiPremoves: boolean;
  white: { kind: 'human' | 'ai'; label: string };
  black: { kind: 'human' | 'ai'; label: string };
  moves: ControlMoveDto[];
  pgn: string;
}

export type ServerToClientBridgeMsg =
  | {
      type: 'welcome';
      bridgeId: string;
      username: string;
      protocolVersion: number;
      latestCliVersion: string;
      minCliVersion: string;
      baselineCatalog: BridgeProviderCatalog[];
      serverTs: number;
    }
  | {
      type: 'rpc';
      requestId: string;
      method: 'dispatch_turn';
      params: BridgeTurnDispatchParams;
    }
  | {
      type: 'rpc';
      requestId: string;
      method: 'stop_match';
      params: BridgeStopMatchParams;
    }
  | {
      type: 'rpc';
      requestId: string;
      method: 'refresh_models';
      params: BridgeRefreshModelsParams;
    }
  | {
      type: 'rpc';
      requestId: string;
      method: 'search_models';
      params: BridgeSearchModelsParams;
    }
  | {
      type: 'control_response';
      requestId: string;
      ok: true;
      state: ControlMatchDetailDto;
    }
  | {
      type: 'control_response';
      requestId: string;
      ok: false;
      error: string;
    }
  | {
      type: 'pong';
      ts: number;
      serverTs: number;
    }
  | {
      type: 'revoked';
      reason: string;
    };

export function compareSemver(a?: string | null, b?: string | null): number {
  const parse = (v?: string | null) =>
    String(v || '0.0.0')
      .replace(/^v/, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function countCatalogModels(catalog: ReadonlyArray<BridgeProviderCatalog>): number {
  let total = 0;
  for (const g of catalog) total += Object.keys(g.models).length;
  return total;
}
