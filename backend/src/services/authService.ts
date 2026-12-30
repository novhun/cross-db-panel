import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { DB_TYPES, type ConnectionConfig, type DbType } from '../adapters/base.adapter.js';
import type { PublicConnection } from '../db/localStore.js';
import { AppError } from '../utils/errors.js';

export type AuthMode = 'none' | 'password' | 'sso';

export const SESSION_COOKIE = 'crossdb_session';
const MAX_TOKEN_TTL_MS = 5 * 60_000;

const ssoPayloadSchema = z.object({
  jti: z.string().min(8).max(128),
  exp: z.number().int().positive(),
  name: z.string().trim().min(1).max(120),
  type: z.enum(DB_TYPES).refine((t) => t !== 'sqlite', 'SQLite is not allowed in SSO mode'),
  host: z.string().trim().max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().max(255).optional(),
  password: z.string().max(2048).optional(),
  database: z.string().max(255).optional(),
  uri: z.string().max(4096).optional(),
  authSource: z.string().max(255).optional(),
  ssl: z.boolean().optional(),
  sslVerify: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  returnUrl: z.string().trim().max(500).optional(),
});

export type SsoLaunchPayload = z.infer<typeof ssoPayloadSchema>;

export interface AuthSession {
  id: string;
  mode: 'password' | 'sso';
  lastUsed: number;
  connection?: ConnectionConfig;
  returnUrl?: string;
}

export interface AuthOptions {
  mode: AuthMode;
  adminUser: string;
  adminPassword?: string;
  ssoSecret?: string;
  idleMs: number;
  disabledEngines: readonly DbType[];
  appName: string;
  returnUrl: string;
}

function deriveKey(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

/** Encrypts an SSO launch payload with AES-256-GCM (useful for tests & SDK helpers). */
export function sealSsoToken(payload: SsoLaunchPayload, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

/** Decrypts and validates an SSO launch token. */
export function openSsoToken(token: string, secret: string): SsoLaunchPayload {
  let raw: Buffer;
  try {
    raw = Buffer.from(token.trim(), 'base64url');
  } catch {
    throw new AppError(401, 'INVALID_SSO_TOKEN', 'Invalid launch token');
  }
  if (raw.length < 29) throw new AppError(401, 'INVALID_SSO_TOKEN', 'Invalid launch token');

  let plaintext: string;
  try {
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret), iv);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new AppError(401, 'INVALID_SSO_TOKEN', 'Invalid or tampered launch token');
  }

  let json: unknown;
  try {
    json = JSON.parse(plaintext);
  } catch {
    throw new AppError(401, 'INVALID_SSO_TOKEN', 'Malformed launch token');
  }

  const parsed = ssoPayloadSchema.safeParse(json);
  if (!parsed.success) {
    throw new AppError(401, 'INVALID_SSO_TOKEN', 'Invalid launch token payload');
  }
  const now = Date.now();
  if (parsed.data.exp <= now) {
    throw new AppError(401, 'SSO_TOKEN_EXPIRED', 'Launch token has expired. Open Studio again from your dashboard.');
  }
  if (parsed.data.exp > now + MAX_TOKEN_TTL_MS) {
    throw new AppError(401, 'INVALID_SSO_TOKEN', 'Launch token lifetime is too long');
  }
  return parsed.data;
}

export function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function toPublicConnection(c: ConnectionConfig): PublicConnection {
  const { password, uri, ...rest } = c;
  return {
    ...rest,
    hasPassword: Boolean(password),
    hasUri: Boolean(uri),
  };
}

/** Manages in-memory password & SSO sessions, replay protection, and idle expiry. */
export class AuthService {
  private readonly sessions = new Map<string, AuthSession>();
  private readonly usedJtis = new Map<string, number>();
  private readonly sweep: NodeJS.Timeout;

  constructor(
    readonly options: AuthOptions,
    private readonly onDisconnect?: (connectionId: string) => Promise<void>,
  ) {
    this.sweep = setInterval(() => this.prune(), 60_000);
    this.sweep.unref();
  }

  private prune(): void {
    const now = Date.now();
    for (const [jti, exp] of this.usedJtis) {
      if (exp <= now) this.usedJtis.delete(jti);
    }
    for (const [id, session] of this.sessions) {
      if (now - session.lastUsed > this.options.idleMs) {
        this.sessions.delete(id);
        if (session.connection) void this.onDisconnect?.(session.connection.id);
      }
    }
  }

  getSessionFromRequest(req: Request): AuthSession | null {
    const sid = parseCookie(req.headers.cookie, SESSION_COOKIE);
    if (!sid) return null;
    const session = this.sessions.get(sid);
    if (!session) return null;
    if (Date.now() - session.lastUsed > this.options.idleMs) {
      this.sessions.delete(sid);
      if (session.connection) void this.onDisconnect?.(session.connection.id);
      return null;
    }
    session.lastUsed = Date.now();
    return session;
  }

  getEphemeralConnection(connectionId: string): ConnectionConfig | undefined {
    for (const session of this.sessions.values()) {
      if (session.connection?.id === connectionId) return session.connection;
    }
    return undefined;
  }

  loginWithPassword(username: string, password: string): AuthSession {
    if (this.options.mode !== 'password' || !this.options.adminPassword) {
      throw new AppError(400, 'AUTH_DISABLED', 'Password login is not enabled');
    }
    if (!safeEqual(username.trim(), this.options.adminUser) || !safeEqual(password, this.options.adminPassword)) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
    }
    const id = randomBytes(32).toString('base64url');
    const session: AuthSession = { id, mode: 'password', lastUsed: Date.now() };
    this.sessions.set(id, session);
    return session;
  }

  launchWithSso(token: string): AuthSession {
    if (this.options.mode !== 'sso' || !this.options.ssoSecret) {
      throw new AppError(400, 'SSO_DISABLED', 'SSO mode is not enabled');
    }
    const payload = openSsoToken(token, this.options.ssoSecret);
    if (this.options.disabledEngines.includes(payload.type)) {
      throw new AppError(403, 'ENGINE_DISABLED', `Engine "${payload.type}" is disabled on this server`);
    }
    if (this.usedJtis.has(payload.jti)) {
      throw new AppError(401, 'SSO_TOKEN_USED', 'This launch link was already used. Open Studio again from your dashboard.');
    }
    this.usedJtis.set(payload.jti, payload.exp);

    const id = randomBytes(32).toString('base64url');
    const connectionId = `sso-${randomBytes(12).toString('hex')}`;
    const connection: ConnectionConfig = {
      id: connectionId,
      name: payload.name,
      type: payload.type,
      host: payload.host ?? '',
      port: payload.port ?? 0,
      username: payload.username ?? '',
      password: payload.password ?? '',
      database: payload.database ?? '',
      uri: payload.uri ?? '',
      filePath: '',
      authSource: payload.authSource ?? '',
      ssl: payload.ssl ?? false,
      sslVerify: payload.sslVerify ?? false,
      readOnly: payload.readOnly ?? false,
    };
    const session: AuthSession = {
      id,
      mode: 'sso',
      lastUsed: Date.now(),
      connection,
      returnUrl: payload.returnUrl || this.options.returnUrl || undefined,
    };
    this.sessions.set(id, session);
    return session;
  }

  async destroySession(req: Request): Promise<void> {
    const sid = parseCookie(req.headers.cookie, SESSION_COOKIE);
    if (!sid) return;
    const session = this.sessions.get(sid);
    this.sessions.delete(sid);
    if (session?.connection) await this.onDisconnect?.(session.connection.id);
  }

  setSessionCookie(req: Request, res: Response, sessionId: string): void {
    const secure = req.secure || req.protocol === 'https';
    res.cookie(SESSION_COOKIE, sessionId, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: this.options.idleMs,
    });
  }

  clearSessionCookie(res: Response): void {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  async close(): Promise<void> {
    clearInterval(this.sweep);
    const ids = [...this.sessions.values()].map((s) => s.connection?.id).filter((id): id is string => Boolean(id));
    this.sessions.clear();
    this.usedJtis.clear();
    await Promise.all(ids.map((id) => this.onDisconnect?.(id)));
  }
}
