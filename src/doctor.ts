import { loadCredentials, normalizeServerOrigin } from './config';
import { CLI_VERSION, compareSemver, countCatalogModels } from './protocol';
import { T3CodeAdapter } from './t3-adapter';

export async function runDoctor(options: { server?: string; projectDir?: string; scratch?: boolean }): Promise<number> {
  const server = normalizeServerOrigin(options.server);
  let failures = 0;
  const pass = (label: string, detail: string) => console.log(`  [ok]   ${label}: ${detail}`);
  const warn = (label: string, detail: string) => console.log(`  [warn] ${label}: ${detail}`);
  const fail = (label: string, detail: string) => {
    failures++;
    console.log(`  [fail] ${label}: ${detail}`);
  };

  console.log(`\nT3 Chess CLI Doctor (v${CLI_VERSION})\n`);

  const runtime =
    typeof (globalThis as { Bun?: { version: string } }).Bun !== 'undefined'
      ? `Bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}`
      : `Node ${process.versions.node}`;
  pass('Runtime', `${runtime} (${process.platform}/${process.arch})`);

  // 1. Arena health & CLI version check
  try {
    const healthRes = await fetch(`${server}/api/cli/meta`);
    if (healthRes.ok) {
      const meta = (await healthRes.json()) as { latestVersion?: string; origin?: string };
      pass('Arena', `${server} reachable`);
      if (meta.latestVersion && compareSemver(CLI_VERSION, meta.latestVersion) < 0) {
        warn('CLI version', `v${CLI_VERSION} (latest is v${meta.latestVersion} — run with \`npx -y t3chess@latest\`)`);
      } else {
        pass('CLI version', `v${CLI_VERSION} (up to date)`);
      }
    } else {
      fail('Arena', `${server} returned HTTP ${healthRes.status}`);
    }
  } catch (err) {
    fail('Arena', `Could not reach ${server} (${err instanceof Error ? err.message : String(err)})`);
  }

  // 2. Stored credentials
  const creds = loadCredentials(server);
  if (!creds) {
    warn('Auth', `Not signed in for ${server}. Run \`t3chess login\` or use \`--code XXXX-XXXX\`.`);
  } else {
    try {
      const meRes = await fetch(`${server}/api/bridge/me`, {
        headers: { Authorization: `Bearer ${creds.token}` },
      });
      if (meRes.ok) {
        const me = (await meRes.json()) as { username?: string; bridgeId?: string; online?: boolean };
        pass('Auth', `Signed in as @${me.username || creds.username} (${me.bridgeId || creds.bridgeId})`);
      } else {
        fail('Auth', `Saved token was rejected or revoked (${meRes.status}). Run \`t3chess login\`.`);
      }
    } catch (err) {
      fail('Auth', `Could not verify token (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  // 3. Local T3 Code check
  const adapter = new T3CodeAdapter({ projectDir: options.projectDir, scratch: options.scratch });
  try {
    const snap = await adapter.probe(false);
    if (snap.t3Status === 'connected') {
      const models = countCatalogModels(snap.catalog);
      const mode = snap.capabilities.mcp ? 'MCP live catalog' : 'CLI catalog';
      pass(
        'T3 Code',
        `${snap.t3Version || 'installed'}${snap.t3EnvName ? ` · ${snap.t3EnvName}` : ''} · ${snap.catalog.length} providers, ${models} models (${mode})`
      );
    } else {
      fail('T3 Code', snap.t3Error || 'Not connected');
    }
  } finally {
    await adapter.cleanup();
  }

  console.log('');
  return failures === 0 ? 0 : 1;
}

export async function runStatus(options: { server?: string }): Promise<number> {
  const server = normalizeServerOrigin(options.server);
  const creds = loadCredentials(server);
  if (!creds) {
    console.log(`Not signed in to ${server}. Run \`t3chess login\` or \`t3chess --code XXXX-XXXX\`.`);
    return 1;
  }
  const res = await fetch(`${server}/api/bridge/me`, {
    headers: { Authorization: `Bearer ${creds.token}` },
  });
  if (!res.ok) {
    console.log(`Saved credentials for ${server} are invalid or revoked. Run \`t3chess login\`.`);
    return 1;
  }
  const me = (await res.json()) as { username: string; bridgeId: string; name: string; online: boolean; t3Status: string };
  console.log(`Account:  @${me.username}`);
  console.log(`Server:   ${server}`);
  console.log(`Bridge:   ${me.name} (${me.bridgeId})`);
  console.log(`Status:   ${me.online ? `Online (T3 Code: ${me.t3Status})` : 'Offline (start with `npx -y t3chess@latest`)'}`);
  return 0;
}
