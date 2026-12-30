import type { RequestHandler } from 'express';
import { config } from '../config.js';
import { AppError } from '../utils/errors.js';

const hostname = (host: string) => host.replace(/:\d+$/, '').toLowerCase();

/** Matches an exact hostname or a wildcard entry like `*.example.com`. */
export function hostMatches(rawHost: string, patterns: readonly string[]): boolean {
  const host = hostname(rawHost);
  if (!host) return false;
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === host) return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // ".example.com"
      if (host.length > suffix.length && host.endsWith(suffix)) return true;
    }
  }
  return false;
}

/**
 * Refuses unknown Host names (DNS rebinding) and any request coming from an
 * origin that is not allowed. Cross-origin POSTs to `/sso/launch` are exempted
 * from the Origin check because the AES-256-GCM one-time launch token itself
 * authenticates the caller.
 */
export const localGuard: RequestHandler = (req, _res, next) => {
  const host = req.headers.host ?? '';
  if (!hostMatches(host, config.ALLOWED_HOSTS)) {
    throw new AppError(403, 'HOST_NOT_ALLOWED', `Host "${host}" is not in ALLOWED_HOSTS`);
  }
  if (req.method === 'POST' && req.path === '/sso/launch') {
    next();
    return;
  }
  const { origin } = req.headers;
  const proto = req.secure || req.protocol === 'https' ? 'https' : 'http';
  if (
    origin &&
    !config.CORS_ORIGINS.includes(origin) &&
    origin !== `${proto}://${host}` &&
    origin !== `${req.protocol}://${host}`
  ) {
    throw new AppError(403, 'ORIGIN_NOT_ALLOWED', `Origin "${origin}" is not in CORS_ORIGINS`);
  }
  next();
};
