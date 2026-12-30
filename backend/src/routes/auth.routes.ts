import express, { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { toPublicConnection, type AuthService, type AuthSession } from '../services/authService.js';
import { checkForUpdate, triggerSelfUpdate, verifyAdminSignature } from '../services/updateService.js';
import { AppError } from '../utils/errors.js';

declare module 'express-serve-static-core' {
  interface Request {
    authSession?: AuthSession;
  }
}

const loginSchema = z.object({
  username: z.string().min(1).max(120),
  password: z.string().min(1).max(500),
});

const launchSchema = z.object({
  token: z.string().min(10).max(8192),
});

/** Public auth & SSO launch endpoints mounted before `authGuard`. */
export function authRoutes(auth: AuthService): Router {
  const router = Router();

  router.get('/auth/status', (req, res) => {
    const { mode, appName, returnUrl, disabledEngines } = auth.options;
    if (mode === 'none') {
      res.json({
        authMode: mode,
        authenticated: true,
        appName,
        returnUrl: returnUrl || null,
        disabledEngines,
      });
      return;
    }
    const session = auth.getSessionFromRequest(req);
    res.json({
      authMode: mode,
      authenticated: Boolean(session),
      appName,
      returnUrl: session?.returnUrl || returnUrl || null,
      disabledEngines,
      ...(session?.connection ? { ssoConnection: toPublicConnection(session.connection) } : {}),
    });
  });

  router.post('/auth/login', (req, res) => {
    const { username, password } = loginSchema.parse(req.body);
    const session = auth.loginWithPassword(username, password);
    auth.setSessionCookie(req, res, session.id);
    res.json({ ok: true });
  });

  router.post('/auth/logout', async (req, res) => {
    await auth.destroySession(req);
    auth.clearSessionCookie(res);
    res.status(204).end();
  });

  // Accepts both JSON ({ token }) and HTML form POST (application/x-www-form-urlencoded).
  router.post('/sso/launch', express.urlencoded({ extended: false, limit: '32kb' }), (req, res) => {
    const { token } = launchSchema.parse(req.body);
    const session = auth.launchWithSso(token);
    auth.setSessionCookie(req, res, session.id);
    const acceptsJson = req.is('application/json') && !req.accepts('html');
    if (acceptsJson) {
      res.json({ ok: true, connectionId: session.connection?.id });
      return;
    }
    res.redirect(303, '/');
  });

  const requireAdminUpdateAuth = (req: Request) => {
    if (auth.options.mode === 'sso') {
      if (!verifyAdminSignature(req, auth.options.ssoSecret)) {
        throw new AppError(401, 'UNAUTHORIZED', 'Invalid admin update signature');
      }
      return;
    }
    if (auth.options.mode === 'password') {
      const session = auth.getSessionFromRequest(req);
      if (!session) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
  };

  router.get('/admin/update', async (req, res) => {
    requireAdminUpdateAuth(req);
    res.json(await checkForUpdate());
  });

  router.post('/admin/update', async (req, res) => {
    requireAdminUpdateAuth(req);
    res.json(await triggerSelfUpdate());
  });

  return router;
}

/** Enforces session authentication and strict single-connection isolation in SSO mode. */
export function createAuthGuard(auth: AuthService): RequestHandler {
  return (req: Request, _res, next) => {
    if (auth.options.mode === 'none') {
      next();
      return;
    }

    const session = auth.getSessionFromRequest(req);
    if (!session) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    req.authSession = session;

    if (auth.options.mode === 'sso') {
      const scopedId = session.connection?.id;
      if (!scopedId) throw new AppError(401, 'UNAUTHORIZED', 'Invalid SSO session');

      // Live DB-to-DB transfer requires two connections, not allowed in isolated single-DB SSO mode.
      if (req.path === '/transfer' || req.path.startsWith('/transfer/')) {
        throw new AppError(403, 'SSO_FORBIDDEN', 'Live database transfer is disabled in SSO mode');
      }

      // Enforce that any `/connections/:id...` path accesses ONLY this session's scoped connection.
      const match = /^\/connections\/([^/]+)/.exec(req.path);
      if (match?.[1]) {
        const targetId = decodeURIComponent(match[1]);
        if (targetId !== scopedId) {
          throw new AppError(403, 'SSO_FORBIDDEN', 'You can only access the database for this session');
        }
      }
    }

    next();
  };
}
