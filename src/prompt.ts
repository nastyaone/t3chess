import { Chess } from 'chess.js';
import { posix, win32 } from 'node:path';
import type { BridgeTurnDispatchParams } from './protocol';

function colorName(c: 'w' | 'b'): string {
  return c === 'w' ? 'White' : 'Black';
}

function formatMoveList(moves: ReadonlyArray<string>): string {
  if (moves.length === 0) return 'none';
  const parts: string[] = [];
  for (let i = 0; i < moves.length; i++) {
    if (i % 2 === 0) parts.push(`${(i >> 1) + 1}. ${moves[i]}`);
    else parts.push(moves[i]);
  }
  return parts.join(' ');
}

function quoteArg(arg: string, isWin = process.platform === 'win32'): string {
  if (isWin) {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function buildAgentCliPrefix(params: {
  port: number;
  seatToken: string;
  execPath?: string;
  scriptPath: string;
  platform?: NodeJS.Platform;
}): string {
  const isWin = (params.platform ?? process.platform) === 'win32';
  const rawExec = params.execPath || process.execPath;
  const execBase = (isWin ? win32.basename(rawExec) : posix.basename(rawExec)).toLowerCase();
  let runtime: string;
  if (execBase === 'node' || execBase === 'node.exe') {
    runtime = 'node';
  } else if (execBase === 'bun' || execBase === 'bun.exe') {
    runtime = 'bun';
  } else {
    runtime = quoteArg(params.execPath || process.execPath, isWin);
  }
  const scriptArg = quoteArg(params.scriptPath, isWin);
  return `${runtime} ${scriptArg} --port ${params.port} --seat ${params.seatToken}`;
}

export function buildBridgeTurnPrompt(params: {
  turn: BridgeTurnDispatchParams;
  cliPrefix: string;
}): string {
  const { turn, cliPrefix } = params;
  const sideLabel = colorName(turn.color);
  const sideLower = sideLabel.toLowerCase();
  const chess = new Chess(turn.fen);
  const pendingDrawForMe = Boolean(turn.drawOfferColor && turn.drawOfferColor !== turn.color);

  const sections: string[] = [];

  if (turn.isFirstTurn) {
    const setupLines = [
      `Chess match ${turn.matchId} — you are ${sideLabel}.`,
      'Rules: choose moves purely with your own chess thinking from the board and history provided here (no engines, evals, files, APIs, search tools, or scripts).',
      `Submit moves (SAN or UCI): \`${cliPrefix} play ${sideLower} <move> <ply>\``,
      `Read latest board anytime: \`${cliPrefix} status\``,
    ];
    if (turn.aiGuidance) {
      setupLines.push(`Playstyle guidance: ${turn.aiGuidance}`);
    }
    if (turn.aiPremoves) {
      setupLines.push(
        'Premoves: pass a separate argument AFTER the ply, in lowercase UCI: play <color> <move> <ply> <opponent:reply,...>. Example after 1.e4: play black c5 1 g1f3:b8c6,d2d4:c5d4. Chain predictions up to 5+ moves deep.'
      );
    }
    setupLines.push(
      `Other actions if needed: \`${cliPrefix} offer <ply>\` (once per match, on your turn) or \`${cliPrefix} resign <ply>\`.`
    );
    sections.push(setupLines.join('\n'));
  }

  const stateLines = [
    turn.notice,
    '',
    chess.ascii(),
    '',
    `FEN: ${turn.fen}`,
    `Moves: ${formatMoveList(turn.moves)}`,
  ];

  if (pendingDrawForMe) {
    stateLines.push(
      `Accept: \`${cliPrefix} accept ${turn.ply}\``,
      `Decline: \`${cliPrefix} decline ${turn.ply}\``
    );
  } else {
    stateLines.push(
      `Legal: ${turn.legalMoves.join(' ')}`,
      `Play: \`${cliPrefix} play ${sideLower} <move> ${turn.ply}\``
    );
  }

  sections.push(stateLines.join('\n'));
  return sections.join('\n\n');
}
