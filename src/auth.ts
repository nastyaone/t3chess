import { spawn } from 'node:child_process';
import { arch, hostname, platform } from 'node:os';
import { saveCredentials, type StoredCredentials } from './config';
import { CLI_VERSION } from './protocol';

function openBrowserUrl(url: string): void {
  try {
    if (process.platform === 'darwin') {
      const child = spawn('open', [url], { stdio: 'ignore', detached: true });
      child.unref();
    } else if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
      child.unref();
    }
  } catch {
    // Non-fatal on headless/SSH machines
  }
}

function deviceMetadata() {
  return {
    hostname: hostname(),
    platform: platform(),
    arch: arch(),
    cliVersion: CLI_VERSION,
  };
}

export async function exchangePairingCode(params: {
  server: string;
  code: string;
  ephemeral?: boolean;
}): Promise<StoredCredentials> {
  const res = await fetch(`${params.server}/api/cli/auth/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: params.code,
      ...deviceMetadata(),
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    bridgeId?: string;
    token?: string;
    username?: string;
    error?: string;
  };
  if (!res.ok || !data.token || !data.bridgeId) {
    throw new Error(data.error || `Pairing failed (${res.status}).`);
  }
  const creds: StoredCredentials = {
    server: params.server,
    bridgeId: data.bridgeId,
    token: data.token,
    username: data.username || 'Player',
    savedAt: Date.now(),
  };
  if (!params.ephemeral) {
    saveCredentials(creds);
  }
  return creds;
}

export async function runDeviceLogin(params: {
  server: string;
  noBrowser?: boolean;
  ephemeral?: boolean;
  log?: (msg: string) => void;
}): Promise<StoredCredentials> {
  const log = params.log ?? console.log;
  const startRes = await fetch(`${params.server}/api/cli/auth/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(deviceMetadata()),
  });
  const started = (await startRes.json().catch(() => ({}))) as {
    deviceCode?: string;
    userCode?: string;
    verifyUrl?: string;
    expiresAt?: number;
    intervalMs?: number;
    error?: string;
  };
  if (!startRes.ok || !started.deviceCode || !started.userCode || !started.verifyUrl) {
    throw new Error(started.error || `Could not start CLI login (${startRes.status}).`);
  }

  log('');
  log(`  Authorize this CLI in your browser:`);
  log(`  ${started.verifyUrl}`);
  log(`  Code: ${started.userCode}`);
  log('');

  if (!params.noBrowser) {
    openBrowserUrl(started.verifyUrl);
  }

  const intervalMs = Math.max(1500, started.intervalMs ?? 2000);
  const deadline = started.expiresAt ?? Date.now() + 10 * 60 * 1000;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const pollRes = await fetch(`${params.server}/api/cli/auth/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: started.deviceCode }),
    });
    const polled = (await pollRes.json().catch(() => ({}))) as {
      status?: 'pending' | 'approved' | 'expired';
      bridgeId?: string;
      token?: string;
      username?: string;
      error?: string;
    };
    if (polled.status === 'approved' && polled.token && polled.bridgeId) {
      const creds: StoredCredentials = {
        server: params.server,
        bridgeId: polled.bridgeId,
        token: polled.token,
        username: polled.username || 'Player',
        savedAt: Date.now(),
      };
      if (!params.ephemeral) {
        saveCredentials(creds);
      }
      return creds;
    }
    if (polled.status === 'expired' || pollRes.status === 410) {
      throw new Error(polled.error || 'Login code expired. Please try again.');
    }
    if (!pollRes.ok && pollRes.status !== 200) {
      throw new Error(polled.error || `Login poll failed (${pollRes.status}).`);
    }
  }

  throw new Error('Login timed out. Please try again.');
}
