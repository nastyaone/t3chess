import { Chess } from 'chess.js';
import type { BridgeControlCommand, ControlMatchDetailDto } from './protocol';

const ACTIONS: BridgeControlCommand[] = ['offer', 'accept', 'decline', 'resign'];

function colorName(c: 'w' | 'b'): string {
  return c === 'w' ? 'White' : 'Black';
}

function parseColor(raw?: string): 'w' | 'b' | undefined {
  if (!raw) return undefined;
  return ({ white: 'w', black: 'b', w: 'w', b: 'b' } as const)[raw.toLowerCase()];
}

export async function runAgentCommand(params: {
  port: number;
  seat: string;
  command: BridgeControlCommand;
  args: string[];
}): Promise<string> {
  const { port, seat, command, args } = params;
  const payload: Record<string, unknown> = { seat, command };

  if (command === 'play') {
    // Accept either: play <white|black> <move> <ply> [premove]  OR  play <move> <ply> [premove]
    const maybeColor = parseColor(args[0]);
    let move: string | undefined;
    let plyArg: string | undefined;
    let restArg: string | undefined;
    let restArg2: string | undefined;

    if (maybeColor) {
      payload.color = maybeColor;
      [, move, plyArg, restArg, restArg2] = args;
    } else {
      [move, plyArg, restArg, restArg2] = args;
    }
    if (!move || plyArg === undefined) {
      throw new Error('Usage: play <white|black> <move> <ply> [expected:reply,...]');
    }
    const isExplicitRole = restArg === 'human' || restArg === 'ai';
    payload.move = move;
    payload.ply = Number(plyArg);
    const premove = isExplicitRole ? restArg2 : restArg;
    if (premove) payload.premove = premove;
  } else if (ACTIONS.includes(command)) {
    const [plyArg, arg2, arg3] = args;
    payload.ply = Number(plyArg ?? 0);
    const explicitColor = parseColor(arg3) ?? parseColor(arg2);
    if (explicitColor) payload.color = explicitColor;
  }

  const res = await fetch(`http://127.0.0.1:${port}/control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({ error: `Bridge returned ${res.status}` }))) as
    | ControlMatchDetailDto
    | { error?: string };

  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  }

  const state = data as ControlMatchDetailDto;
  if (command !== 'status') {
    const lines: string[] = [];
    const lastMove = state.moves[state.moves.length - 1];
    const summary =
      command === 'play' && lastMove
        ? `Played ${lastMove.san} (ply ${state.ply}). ${state.result ?? `${colorName(state.turn)} to move${state.inCheck ? ' in check' : ''}.`}`
        : `OK (ply ${state.ply}). ${state.result ?? (state.drawOfferColor ? `${colorName(state.drawOfferColor)} offered a draw.` : `${colorName(state.turn)} to move.`)}`;
    lines.push(summary);
    if (state.status === 'finished' || state.status === 'aborted') {
      lines.push(
        'Game has ended. Do not submit any further moves; settle this thread with t3_thread_organize(action="settle").'
      );
    }
    return lines.join('\n');
  }

  const chess = new Chess(state.fen);
  const lines = [
    `Match: ${state.id} (${state.status})`,
    chess.ascii(),
    `White: ${state.white.label} (${state.white.kind}) · Black: ${state.black.label} (${state.black.kind})`,
    `Ply ${state.ply}. ${state.result ?? `${colorName(state.turn)} to move${state.inCheck ? ' in check' : ''}.`}`,
  ];
  if (state.status === 'finished' || state.status === 'aborted') {
    lines.push(
      'Game has ended. Do not submit any further moves; settle this thread with t3_thread_organize(action="settle").'
    );
  }
  if (state.drawOfferColor) {
    lines.push(`${colorName(state.drawOfferColor)} offers a draw. The other player must accept or decline.`);
  }
  lines.push(`Moves: ${state.moves.map((m) => m.san).join(' ') || 'none'}`);
  lines.push(`FEN: ${state.fen}`);
  return lines.join('\n');
}
