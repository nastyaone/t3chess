import { describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { Chess } from 'chess.js';
import { WebSocketServer } from 'ws';
import { runAgentCommand } from '../src/agent-cmd';
import { BridgeClient } from '../src/bridge-client';
import { LocalControlProxy } from '../src/local-proxy';
import { buildAgentCliPrefix, buildBridgeTurnPrompt } from '../src/prompt';
import type { BridgeTurnDispatchParams, ControlMatchDetailDto } from '../src/protocol';
import {
  mergeObservedThreadsWithBaseline,
  normalizeCapabilitiesPayload,
  quoteWinCmdArg,
  T3CodeAdapter,
} from '../src/t3-adapter';

const execFileAsync = promisify(execFile);

describe('t3chess CLI cross-platform helpers & proxy', () => {
  test('quotes Windows cmd.exe arguments containing spaces or metacharacters', () => {
    expect(quoteWinCmdArg('thread')).toBe('thread');
    expect(quoteWinCmdArg('T3 Chess')).toBe('"T3 Chess"');
    expect(quoteWinCmdArg('T3 Chess · abcd1234 · Gemini Neon (White)')).toBe(
      '"T3 Chess · abcd1234 · Gemini Neon (White)"'
    );
    expect(quoteWinCmdArg('C:\\Users\\Jane Doe\\.t3chess\\workspace')).toBe(
      '"C:\\Users\\Jane Doe\\.t3chess\\workspace"'
    );
    expect(quoteWinCmdArg('')).toBe('""');
    expect(quoteWinCmdArg('say "hi"')).toBe('"say \\"hi\\""');
  });

  test('formats safe cross-platform agent CLI prefixes for POSIX and Windows paths with spaces', () => {
    const posix = buildAgentCliPrefix({
      port: 41234,
      seatToken: 'seat_abc',
      execPath: '/usr/local/bin/node',
      scriptPath: "/Users/O'Connor/cache/cli.mjs",
      platform: 'darwin',
    });
    expect(posix).toBe(`node '/Users/O'\\''Connor/cache/cli.mjs' --port 41234 --seat seat_abc`);

    const win = buildAgentCliPrefix({
      port: 41234,
      seatToken: 'seat_xyz',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      scriptPath: 'C:\\Users\\Jane Doe\\AppData\\Local\\npm-cache\\cli.mjs',
      platform: 'win32',
    });
    expect(win).toBe(`node "C:\\Users\\Jane Doe\\AppData\\Local\\npm-cache\\cli.mjs" --port 41234 --seat seat_xyz`);
  });

  test('normalizes MCP capabilities and merges observed T3 threads with baseline catalog', () => {
    const normalized = normalizeCapabilitiesPayload({
      providers: [
        { providerInstanceId: 'disabled_p', displayName: 'Disabled', canRunChildTask: false, models: [{ id: 'x' }] },
        {
          providerInstanceId: 'antigravity',
          driverKind: 'antigravity',
          displayName: 'Antigravity',
          omittedModels: 4,
          canRunChildTask: true,
          models: [
            {
              id: 'gemini-4-neon',
              label: 'Gemini Neon',
              options: [{ id: 'thought_level', values: ['low', 'high', 'xhigh'], default: 'high' }],
            },
          ],
        },
      ],
    });
    expect(normalized).toHaveLength(1);
    expect(normalized[0].provider).toBe('antigravity');
    expect(normalized[0].omittedModels).toBe(4);
    expect(normalized[0].reasoning['gemini-4-neon']).toEqual({
      id: 'thought_level',
      values: ['low', 'high', 'xhigh'],
      default: 'high',
    });

    const merged = mergeObservedThreadsWithBaseline(
      [{ provider: 'codex_custom', model: 'gpt-custom-1', option: { id: 'reasoningEffort', value: 'high' } }],
      [
        {
          provider: 'claudeAgent',
          name: 'Claude',
          models: { 'claude-opus-5-6': 'Claude Opus 5.6' },
          reasoning: {},
        },
      ]
    );
    expect(merged[0].provider).toBe('codex_custom');
    expect(merged[0].models['gpt-custom-1']).toBe('gpt-custom-1');
    expect(merged[1].provider).toBe('claudeAgent');
  });

  test('LocalControlProxy strictly enforces seat isolation across colors and matches', async () => {
    const chess = new Chess();
    const proxy = new LocalControlProxy(async (req) => {
      if (req.command === 'play') {
        const mv = chess.move(req.move!);
        return {
          ok: true,
          state: {
            id: req.matchId,
            mode: 'ai_vs_ai',
            title: null,
            status: 'active',
            fen: chess.fen(),
            ply: 1,
            turn: chess.turn(),
            inCheck: chess.isCheck(),
            result: null,
            resultReason: null,
            score: '*',
            winnerColor: null,
            drawOfferColor: null,
            drawDeclinedAtPly: null,
            drawOffersUsed: { w: false, b: false },
            aiPremoves: true,
            white: { kind: 'ai', label: 'White AI' },
            black: { kind: 'ai', label: 'Black AI' },
            moves: [
              {
                ply: 1,
                color: mv.color,
                san: mv.san,
                uci: mv.from + mv.to,
                from: mv.from,
                to: mv.to,
                piece: mv.piece,
                captured: mv.captured ?? null,
                promotion: mv.promotion ?? null,
                fenAfter: chess.fen(),
              },
            ],
            pgn: '1. e4',
          },
        };
      }
      return { ok: false, error: 'Not expected' };
    });

    const port = await proxy.start();
    try {
      const whiteSeat = proxy.getOrCreateSeatToken('match123', 'w');
      const blackSeat = proxy.getOrCreateSeatToken('match123', 'b');
      expect(whiteSeat).not.toBe(blackSeat);

      // White seat trying to play as Black is rejected by loopback proxy before touching Arena
      await expect(
        runAgentCommand({ port, seat: whiteSeat, command: 'play', args: ['black', 'e4', '0'] })
      ).rejects.toThrow('White');

      // Invalid seat token is rejected
      await expect(
        runAgentCommand({ port, seat: 'forged_token', command: 'play', args: ['white', 'e4', '0'] })
      ).rejects.toThrow('Invalid or expired');

      // Valid White move succeeds with chess.mjs-parity output
      const out = await runAgentCommand({ port, seat: whiteSeat, command: 'play', args: ['white', 'e4', '0'] });
      expect(out).toContain('Played e4 (ply 1). Black to move.');

      // Revoking match invalidates both seats immediately
      proxy.revokeMatchSeats('match123');
      await expect(
        runAgentCommand({ port, seat: whiteSeat, command: 'status', args: [] })
      ).rejects.toThrow('Invalid or expired');
    } finally {
      await proxy.stop();
    }
  });

  test('builds complete prompts for first turn, follow-up turns, and draw offers', () => {
    const baseTurn: BridgeTurnDispatchParams = {
      matchId: 'abcd1234',
      color: 'w',
      ply: 0,
      generation: 1,
      isFirstTurn: true,
      threadId: null,
      title: 'T3 Chess · abcd1234 · Neon (White)',
      provider: 'antigravity',
      model: 'gemini-4-neon',
      options: { thought_level: 'high' },
      notice: 'Match started. White to move (ply 0).',
      fen: new Chess().fen(),
      moves: [],
      legalMoves: new Chess().moves(),
      drawOfferColor: null,
      aiPremoves: true,
      aiGuidance: 'Play boldly',
    };
    const p1 = buildBridgeTurnPrompt({ turn: baseTurn, cliPrefix: 'node "/tmp/cli.mjs" --port 9999 --seat s1' });
    expect(p1).toContain('Chess match abcd1234 — you are White.');
    expect(p1).toContain('Playstyle guidance: Play boldly');
    expect(p1).toContain('Premoves:');
    expect(p1).toContain('`node "/tmp/cli.mjs" --port 9999 --seat s1 play white <move> 0`');
    expect(p1).toContain('`node "/tmp/cli.mjs" --port 9999 --seat s1 status`');

    const pDraw = buildBridgeTurnPrompt({
      turn: { ...baseTurn, isFirstTurn: false, drawOfferColor: 'b', notice: 'Black offered a draw.' },
      cliPrefix: 'node "/tmp/cli.mjs" --port 9999 --seat s1',
    });
    expect(pDraw).not.toContain('Rules:');
    expect(pDraw).toContain('Accept: `node "/tmp/cli.mjs" --port 9999 --seat s1 accept 0`');
    expect(pDraw).toContain('Decline: `node "/tmp/cli.mjs" --port 9999 --seat s1 decline 0`');
  });

  test('end-to-end: BridgeClient + compiled dist/cli.mjs running under Node executes live status & play over WebSocket', async () => {
    const chess = new Chess();
    const moves: ControlMatchDetailDto['moves'] = [];
    const httpServer = createServer();
    const wss = new WebSocketServer({ server: httpServer, path: '/ws/bridge' });

    const serverEvents: Array<Record<string, unknown>> = [];
    let activeServerSocket: import('ws').WebSocket | null = null;

    wss.on('connection', (ws) => {
      activeServerSocket = ws;
      ws.send(
        JSON.stringify({
          type: 'welcome',
          bridgeId: 'br_e2e',
          username: 'tester',
          protocolVersion: 1,
          latestCliVersion: '0.1.0',
          minCliVersion: '0.1.0',
          baselineCatalog: [],
          serverTs: Date.now(),
        })
      );
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        serverEvents.push(msg);
        if (msg.type === 'control_request') {
          const command = msg.command as string;
          if (command === 'play') {
            const mv = chess.move(String(msg.move));
            moves.push({
              ply: moves.length + 1,
              color: mv.color,
              san: mv.san,
              uci: mv.from + mv.to,
              from: mv.from,
              to: mv.to,
              piece: mv.piece,
              captured: mv.captured ?? null,
              promotion: mv.promotion ?? null,
              fenAfter: chess.fen(),
            });
          }
          const state: ControlMatchDetailDto = {
            id: String(msg.matchId),
            mode: 'player_vs_ai',
            title: 'E2E Test',
            status: 'active',
            fen: chess.fen(),
            ply: moves.length,
            turn: chess.turn(),
            inCheck: chess.isCheck(),
            result: null,
            resultReason: null,
            score: '*',
            winnerColor: null,
            drawOfferColor: null,
            drawDeclinedAtPly: null,
            drawOffersUsed: { w: false, b: false },
            aiPremoves: true,
            white: { kind: 'ai', label: 'Gemini Neon' },
            black: { kind: 'human', label: 'tester' },
            moves,
            pgn: moves.map((m) => m.san).join(' '),
          };
          ws.send(JSON.stringify({ type: 'control_response', requestId: msg.requestId, ok: true, state }));
        }
      });
    });

    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', () => r()));
    const serverPort = (httpServer.address() as AddressInfo).port;

    let capturedPrompt = '';
    class MockAdapter extends T3CodeAdapter {
      override async probe() {
        return {
          t3Status: 'connected' as const,
          t3Version: 't3 v0.1.17',
          t3EnvName: 'Test Box',
          t3Error: null,
          capabilities: { mcp: true, liveSearch: true },
          catalog: [
            {
              provider: 'antigravity',
              name: 'Antigravity',
              models: { 'gemini-4-neon': 'Gemini Neon' },
              reasoning: {},
            },
          ],
        };
      }
      override async dispatchTurn(_turn: BridgeTurnDispatchParams, prompt: string) {
        capturedPrompt = prompt;
        return { threadId: 'thr_e2e_1' };
      }
      override async stopMatch() {}
    }

    const cliDist = resolve(import.meta.dir, '..', 'dist', 'cli.mjs');
    const client = new BridgeClient({
      creds: {
        server: `http://127.0.0.1:${serverPort}`,
        bridgeId: 'br_e2e',
        token: 't3c_test_token',
        username: 'tester',
        savedAt: Date.now(),
      },
      scriptPath: cliDist,
      adapter: new MockAdapter(),
      onLog: () => {},
    });

    try {
      await client.startDetachedForTest();
      // Wait for hello handshake
      for (let i = 0; i < 40 && !serverEvents.some((e) => e.type === 'hello'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(serverEvents.some((e) => e.type === 'hello')).toBe(true);

      // Server sends dispatch_turn RPC
      activeServerSocket!.send(
        JSON.stringify({
          type: 'rpc',
          requestId: 'rpc-1',
          method: 'dispatch_turn',
          params: {
            matchId: 'e2ematch',
            color: 'w',
            ply: 0,
            generation: 1,
            isFirstTurn: true,
            threadId: null,
            title: 'T3 Chess · e2ematch · Gemini Neon (White)',
            provider: 'antigravity',
            model: 'gemini-4-neon',
            options: {},
            notice: 'Match started. White to move (ply 0).',
            fen: chess.fen(),
            moves: [],
            legalMoves: chess.moves(),
            drawOfferColor: null,
            aiPremoves: true,
            aiGuidance: null,
          },
        })
      );

      for (let i = 0; i < 40 && !serverEvents.some((e) => e.type === 'rpc_result'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(capturedPrompt).toContain('--port');
      expect(capturedPrompt).toContain('--seat');

      // Extract the exact --port and --seat emitted into the AI prompt and run the REAL compiled CLI via `node`!
      const match = capturedPrompt.match(/--port (\d+) --seat ([A-Za-z0-9_-]+)/);
      expect(match).toBeTruthy();
      const [, proxyPort, seatToken] = match!;

      const statusOut = await execFileAsync('node', [cliDist, '--port', proxyPort, '--seat', seatToken, 'status']);
      expect(statusOut.stdout).toContain('Match: e2ematch (active)');
      expect(statusOut.stdout).toContain('FEN: rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');

      const playOut = await execFileAsync('node', [
        cliDist,
        '--port',
        proxyPort,
        '--seat',
        seatToken,
        'play',
        'white',
        'e4',
        '0',
        'e7e5:g1f3',
      ]);
      expect(playOut.stdout).toContain('Played e4 (ply 1). Black to move.');

      const ctrlEvent = serverEvents.find((e) => e.type === 'control_request' && e.command === 'play');
      expect(ctrlEvent?.move).toBe('e4');
      expect(ctrlEvent?.premove).toBe('e7e5:g1f3');
    } finally {
      await client.stop('test_done');
      wss.close();
      httpServer.close();
    }
  });
});
