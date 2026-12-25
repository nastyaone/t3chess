import { fileURLToPath } from 'node:url';
import { runAgentCommand } from './agent-cmd';
import { exchangePairingCode, runDeviceLogin } from './auth';
import { BridgeClient } from './bridge-client';
import { clearCredentials, loadCredentials, normalizeServerOrigin } from './config';
import { runDoctor, runStatus } from './doctor';
import { CLI_VERSION, DEFAULT_SERVER_ORIGIN, type BridgeControlCommand } from './protocol';

const AGENT_COMMANDS = new Set<BridgeControlCommand>(['status', 'play', 'offer', 'accept', 'decline', 'resign']);

function printHelp(): void {
  console.log(`t3chess v${CLI_VERSION} — Bridge local T3 Code to T3 Code Chess Arena

Usage:
  npx -y t3chess@latest [connect] [options]
  bunx t3chess@latest [connect] [options]

Commands:
  connect, up       Connect local T3 Code to T3 Chess Arena (default)
  login             Sign in via browser or --code without starting the bridge
  logout            Remove saved local credentials
  status            Show account & bridge status
  doctor            Check Arena connectivity, auth, and local T3 Code setup

Options:
  --code <CODE>     Pair immediately using a code from the web app (e.g. K4M9-R2XP)
  --server <URL>    Arena server origin (default: ${DEFAULT_SERVER_ORIGIN})
  --ephemeral       Do not save credentials to disk (memory only for this run)
  --idle <MINUTES>  Auto-disconnect after N minutes with no active games
  --project <DIR>   Custom local folder for the T3 Chess workspace
  --scratch         Use T3 Code scratch folders instead of a T3 Chess project
  --no-browser      Print login URL instead of opening a browser
  --verbose         Log WebSocket diagnostics
  -v, --version     Show CLI version
  -h, --help        Show this help
`);
}

interface ParsedArgs {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

function parseArgv(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  const valueFlags = new Set(['code', 'server', 'idle', 'project', 'port', 'seat']);

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token === '-v' || token === '--version') {
      flags.version = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        if (valueFlags.has(key) && i + 1 < argv.length) {
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(token);
  }
  return { flags, positionals };
}

async function main() {
  const { flags, positionals } = parseArgv(process.argv.slice(2));

  if (flags.version) {
    console.log(CLI_VERSION);
    return;
  }

  // Agent control subcommands (`--port <p> --seat <token> play|status|offer|accept|decline|resign ...`)
  if (typeof flags.port === 'string' && typeof flags.seat === 'string') {
    const [cmd, ...rest] = positionals;
    if (!cmd || !AGENT_COMMANDS.has(cmd as BridgeControlCommand)) {
      throw new Error('Usage: t3chess --port <port> --seat <token> <status|play|offer|accept|decline|resign> ...');
    }
    const out = await runAgentCommand({
      port: Number(flags.port),
      seat: flags.seat,
      command: cmd as BridgeControlCommand,
      args: rest,
    });
    console.log(out);
    return;
  }

  if (flags.help) {
    printHelp();
    return;
  }

  const subcommand = positionals[0] || 'connect';
  const server = normalizeServerOrigin(typeof flags.server === 'string' ? flags.server : undefined);
  const ephemeral = Boolean(flags.ephemeral);
  const noBrowser = Boolean(flags['no-browser']);
  const scratch = Boolean(flags.scratch);
  const verbose = Boolean(flags.verbose);
  const projectDir = typeof flags.project === 'string' ? flags.project : undefined;
  const code = typeof flags.code === 'string' ? flags.code.trim() : undefined;
  const idleMinutes = typeof flags.idle === 'string' ? Number(flags.idle) : undefined;

  if (subcommand === 'logout') {
    const removed = clearCredentials();
    console.log(removed ? 'Cleared saved T3 Chess credentials.' : 'No saved credentials found.');
    return;
  }

  if (subcommand === 'doctor') {
    process.exitCode = await runDoctor({ server, projectDir, scratch });
    return;
  }

  if (subcommand === 'status') {
    process.exitCode = await runStatus({ server });
    return;
  }

  if (subcommand === 'login') {
    const creds = code
      ? await exchangePairingCode({ server, code, ephemeral })
      : await runDeviceLogin({ server, noBrowser, ephemeral });
    console.log(`Signed in as @${creds.username} (${creds.bridgeId}).`);
    console.log('Run `npx -y t3chess@latest` whenever you want to connect your T3 Code.');
    return;
  }

  if (subcommand !== 'connect' && subcommand !== 'up') {
    console.error(`Unknown command: ${subcommand}`);
    printHelp();
    process.exitCode = 1;
    return;
  }

  let creds = code
    ? await exchangePairingCode({ server, code, ephemeral })
    : loadCredentials(server);

  if (!creds) {
    creds = await runDeviceLogin({ server, noBrowser, ephemeral });
  }

  const scriptPath = fileURLToPath(import.meta.url);
  const client = new BridgeClient({
    creds,
    scriptPath,
    projectDir,
    scratch,
    idleMinutes: Number.isFinite(idleMinutes) && (idleMinutes ?? 0) > 0 ? idleMinutes : undefined,
    verbose,
  });

  const handleSignal = () => {
    console.log('\nDisconnecting T3 Chess bridge…');
    void client.stop('signal');
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  await client.start();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
