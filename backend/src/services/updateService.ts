import { execFile } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Request } from 'express';
import { AppError } from '../utils/errors.js';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DEFAULT_REPO = 'novhun/cross-db-panel';
const DEFAULT_BRANCH = 'main';
const SIG_WINDOW_MS = 60_000;

export interface UpdateStatus {
  repo: string;
  branch: string;
  currentSha: string | null;
  latestSha: string | null;
  latestMessage: string | null;
  latestDate: string | null;
  updateAvailable: boolean;
  canAutoUpdate: boolean;
}

function repoSlug(): { repo: string; branch: string } {
  const rawUrl = (process.env.REPO_URL ?? '').trim();
  const branch = (process.env.REPO_BRANCH ?? DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
  const match = /github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?$/i.exec(rawUrl);
  return { repo: match?.[1] ?? DEFAULT_REPO, branch };
}

/** Verifies `X-CrossDB-Admin-Sig: <unixMs>.<hmac-sha256>` signed with SSO_SECRET. */
export function verifyAdminSignature(req: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  const header = req.headers['x-crossdb-admin-sig'];
  if (typeof header !== 'string') return false;
  const dot = header.indexOf('.');
  if (dot === -1) return false;
  const tsRaw = header.slice(0, dot);
  const sig = header.slice(dot + 1);
  const ts = Number(tsRaw);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > SIG_WINDOW_MS) return false;
  const expected = createHmac('sha256', secret).update(`${tsRaw}:${req.method}:${req.path}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readLocalSha(): Promise<string | null> {
  const commitFile = path.join(repoRoot, '.commit');
  if (existsSync(commitFile)) {
    const val = readFileSync(commitFile, 'utf8').trim();
    if (/^[0-9a-f]{7,40}$/i.test(val)) return val.slice(0, 7).toLowerCase();
  }
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd: repoRoot, timeout: 3000 });
    const sha = stdout.trim().toLowerCase();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7) : null;
  } catch {
    return null;
  }
}

export async function checkForUpdate(): Promise<UpdateStatus> {
  const { repo, branch } = repoSlug();
  const currentSha = await readLocalSha();
  const canAutoUpdate = existsSync('/etc/systemd/system/cross-db-update.service');

  let latestSha: string | null = null;
  let latestMessage: string | null = null;
  let latestDate: string | null = null;

  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'cross-db-updater' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new AppError(502, 'UPDATE_CHECK_FAILED', `GitHub returned HTTP ${res.status}`);
    const data = (await res.json()) as {
      sha?: string;
      commit?: { message?: string; committer?: { date?: string } };
    };
    if (typeof data.sha === 'string' && data.sha.length >= 7) {
      latestSha = data.sha.slice(0, 7).toLowerCase();
      latestMessage = data.commit?.message?.split('\n')[0]?.slice(0, 140) ?? null;
      latestDate = data.commit?.committer?.date ?? null;
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(502, 'UPDATE_CHECK_FAILED', 'Could not reach GitHub to check for updates.');
  }

  const updateAvailable = Boolean(latestSha && (!currentSha || currentSha !== latestSha));
  return { repo, branch, currentSha, latestSha, latestMessage, latestDate, updateAvailable, canAutoUpdate };
}

export async function triggerSelfUpdate(): Promise<{ started: true }> {
  if (!existsSync('/etc/systemd/system/cross-db-update.service')) {
    throw new AppError(
      400,
      'AUTO_UPDATE_NOT_ENABLED',
      'One-click updater is not installed on this server yet. Run the 1-line deploy.sh command once via SSH to enable it.',
    );
  }
  try {
    await execFileAsync('sudo', ['-n', '/bin/systemctl', 'start', '--no-block', 'cross-db-update.service'], { timeout: 5000 });
    return { started: true };
  } catch {
    throw new AppError(
      500,
      'UPDATE_START_FAILED',
      'Could not start the updater service. Run deploy.sh once via SSH to refresh sudoers permissions.',
    );
  }
}
