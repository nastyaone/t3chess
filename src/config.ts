import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SERVER_ORIGIN } from './protocol';

export interface StoredCredentials {
  server: string;
  bridgeId: string;
  token: string;
  username: string;
  savedAt: number;
}

export function getConfigDir(): string {
  return process.env.T3CHESS_HOME || join(homedir(), '.t3chess');
}

export function getAuthFilePath(): string {
  return join(getConfigDir(), 'auth.json');
}

export function getDefaultWorkspaceDir(): string {
  return join(getConfigDir(), 'workspace');
}

export function normalizeServerOrigin(raw?: string | null): string {
  const value = (raw || process.env.T3CHESS_SERVER || DEFAULT_SERVER_ORIGIN).trim();
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  return withScheme.replace(/\/+$/, '');
}

export function loadCredentials(serverOrigin?: string): StoredCredentials | null {
  const path = getAuthFilePath();
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredCredentials>;
    if (!parsed.token || !parsed.bridgeId || !parsed.server) return null;
    if (serverOrigin && normalizeServerOrigin(parsed.server) !== normalizeServerOrigin(serverOrigin)) {
      return null;
    }
    return {
      server: normalizeServerOrigin(parsed.server),
      bridgeId: parsed.bridgeId,
      token: parsed.token,
      username: parsed.username || 'Player',
      savedAt: parsed.savedAt || Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveCredentials(creds: StoredCredentials): void {
  const dir = getConfigDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = getAuthFilePath();
  writeFileSync(path, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(path, 0o600);
    } catch {
      // ignore chmod failures on non-POSIX mounts
    }
  }
}

export function clearCredentials(): boolean {
  const path = getAuthFilePath();
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function ensureWorkspaceDir(customDir?: string): string {
  const dir = customDir || getDefaultWorkspaceDir();
  mkdirSync(dir, { recursive: true });
  return dir;
}
