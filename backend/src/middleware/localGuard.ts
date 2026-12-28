import type { RequestHandler } from 'express';
import { config } from '../config.js';
import { AppError } from '../utils/errors.js';

const hostname = (host: string) => host.replace(/:\d+$/, '').toLowerCase();

/**
 * The API can reach every saved database and has no login, so it must not be
 * reachable from other websites open in the same browser. CORS alone only
 * hides responses. This refuses unknown Host names (DNS rebinding) and any
 * request that comes from an origin that is not allowed.
 */
export const localGuard: RequestHandler = (req, _res, next) => {
  const host = req.headers.host ?? '';
  if (!config.ALLOWED_HOSTS.includes(hostname(host))) {
    throw new AppError(403, 'HOST_NOT_ALLOWED', `Host "${host}" is not in ALLOWED_HOSTS`);
  }
  const { origin } = req.headers;
  if (origin && !config.CORS_ORIGINS.includes(origin) && origin !== `${req.protocol}://${host}`) {
    throw new AppError(403, 'ORIGIN_NOT_ALLOWED', `Origin "${origin}" is not in CORS_ORIGINS`);
  }
  next();
};
