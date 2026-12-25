import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BridgeControlCommand, ControlMatchDetailDto } from './protocol';

export interface SeatBinding {
  matchId: string;
  color: 'w' | 'b';
  token: string;
}

export interface LocalControlDispatch {
  matchId: string;
  color: 'w' | 'b';
  command: BridgeControlCommand;
  move?: string;
  ply?: number;
  premove?: string;
}

export type LocalControlHandler = (
  req: LocalControlDispatch
) => Promise<{ ok: true; state: ControlMatchDetailDto } | { ok: false; error: string }>;

export class LocalControlProxy {
  private server: Server | null = null;
  private boundPort = 0;
  private readonly seatsByToken = new Map<string, SeatBinding>();
  private readonly tokenBySeatKey = new Map<string, string>();
  private readonly handler: LocalControlHandler;

  constructor(handler: LocalControlHandler) {
    this.handler = handler;
  }

  get port(): number {
    return this.boundPort;
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort;
    const server = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address() as AddressInfo;
    this.server = server;
    this.boundPort = addr.port;
    return this.boundPort;
  }

  async stop(): Promise<void> {
    this.seatsByToken.clear();
    this.tokenBySeatKey.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  getOrCreateSeatToken(matchId: string, color: 'w' | 'b'): string {
    const key = `${matchId}:${color}`;
    const existing = this.tokenBySeatKey.get(key);
    if (existing) return existing;
    const token = randomBytes(18).toString('base64url');
    this.tokenBySeatKey.set(key, token);
    this.seatsByToken.set(token, { matchId, color, token });
    return token;
  }

  revokeMatchSeats(matchId: string): void {
    for (const color of ['w', 'b'] as const) {
      const key = `${matchId}:${color}`;
      const tok = this.tokenBySeatKey.get(key);
      if (tok) {
        this.tokenBySeatKey.delete(key);
        this.seatsByToken.delete(tok);
      }
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(payload);
    };

    if (req.method !== 'POST' || req.url !== '/control') {
      send(404, { error: 'Not found.' });
      return;
    }

    let rawBody = '';
    for await (const chunk of req) {
      rawBody += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (rawBody.length > 32_768) {
        send(413, { error: 'Request body too large.' });
        return;
      }
    }

    let body: {
      seat?: string;
      command?: BridgeControlCommand;
      color?: 'w' | 'b';
      move?: string;
      ply?: number;
      premove?: string;
    };
    try {
      body = JSON.parse(rawBody);
    } catch {
      send(400, { error: 'Invalid JSON.' });
      return;
    }

    const seat = typeof body.seat === 'string' ? this.seatsByToken.get(body.seat) : undefined;
    if (!seat) {
      send(403, { error: 'Invalid or expired match seat token.' });
      return;
    }

    if (body.color && body.color !== seat.color) {
      send(403, { error: `This seat controls ${seat.color === 'w' ? 'White' : 'Black'}, not the opponent.` });
      return;
    }

    const command = body.command;
    if (!command || !['status', 'play', 'offer', 'accept', 'decline', 'resign'].includes(command)) {
      send(400, { error: 'Unsupported command.' });
      return;
    }

    try {
      const result = await this.handler({
        matchId: seat.matchId,
        color: seat.color,
        command,
        move: body.move,
        ply: body.ply,
        premove: body.premove,
      });
      if (!result.ok) {
        send(409, { error: result.error });
        return;
      }
      send(200, result.state);
    } catch (err) {
      send(502, { error: err instanceof Error ? err.message : 'Bridge control call failed.' });
    }
  }
}
