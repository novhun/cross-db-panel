import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { LocalStore } from './db/localStore.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { hostMatches, localGuard } from './middleware/localGuard.js';
import { authRoutes, createAuthGuard } from './routes/auth.routes.js';
import { backupRoutes } from './routes/backup.routes.js';
import { connectionsRoutes } from './routes/connections.routes.js';
import { explorerRoutes } from './routes/explorer.routes.js';
import { queryRoutes } from './routes/query.routes.js';
import { schemaRoutes } from './routes/schema.routes.js';
import { transferRoutes } from './routes/transfer.routes.js';
import { AuthService } from './services/authService.js';
import { ConnectionManager } from './services/connectionManager.js';
import { QueryRunner } from './services/queryRunner.js';
import { TransferService } from './services/transferService.js';
import { loadKey } from './utils/crypto.js';

export function createApp(): { app: Express; close(): Promise<void> } {
  const store = new LocalStore(config.DATA_DIR, loadKey(config.DATA_DIR, config.ENCRYPTION_KEY));
  let managerRef: ConnectionManager | null = null;
  const auth = new AuthService(
    {
      mode: config.AUTH_MODE,
      adminUser: config.ADMIN_USER,
      adminPassword: config.ADMIN_PASSWORD,
      ssoSecret: config.SSO_SECRET,
      idleMs: config.SESSION_IDLE_MS,
      disabledEngines: config.DISABLED_ENGINES,
      appName: config.APP_NAME,
      returnUrl: config.RETURN_URL,
    },
    async (connectionId) => {
      await managerRef?.disconnect(connectionId);
    },
  );
  const manager = new ConnectionManager(
    store,
    (id) => auth.getEphemeralConnection(id),
    config.SESSION_IDLE_MS,
  );
  managerRef = manager;
  const runner = new QueryRunner();
  const transfer = new TransferService(manager);
  const app = express();

  if (config.TRUST_PROXY) app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          // Monaco sets inline styles and starts its worker from this origin.
          'style-src': ["'self'", "'unsafe-inline'"],
          'font-src': ["'self'", 'data:'],
          'worker-src': ["'self'", 'blob:'],
          // The app may be served over plain HTTP on localhost.
          'upgrade-insecure-requests': null,
        },
      },
      strictTransportSecurity: false,
    }),
  );

  const api = express.Router();
  // Used by Caddy's `on_demand_tls` (`ask`) to approve certificates only for ALLOWED_HOSTS.
  api.get('/tls-check', (req, res) => {
    const domain = typeof req.query.domain === 'string' ? req.query.domain : '';
    if (hostMatches(domain, config.ALLOWED_HOSTS)) {
      res.status(200).send('ok');
      return;
    }
    res.status(403).send('forbidden');
  });
  api.use(localGuard);
  api.use(
    cors({
      origin: config.CORS_ORIGINS,
      credentials: true,
      exposedHeaders: ['Content-Disposition', 'X-Backup-Objects', 'X-Backup-Records'],
    }),
  );
  api.use(express.json({ limit: '10mb' }));
  api.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  api.use(authRoutes(auth));
  api.use(createAuthGuard(auth));
  api.use('/connections', connectionsRoutes(store, manager, auth), explorerRoutes(manager), backupRoutes(manager), schemaRoutes(manager));
  api.use(queryRoutes(manager, runner));
  api.use(transferRoutes(transfer));
  api.use(notFoundHandler);
  app.use('/api', api);

  // After `npm run build`, one process serves both the API and the UI.
  if (existsSync(config.frontendDist)) {
    app.use(express.static(config.frontendDist));
    app.get('/{*path}', (_req, res) => res.sendFile(path.join(config.frontendDist, 'index.html')));
  }
  app.use(errorHandler);

  return {
    app,
    async close() {
      runner.cancelAll();
      await auth.close();
      await manager.closeAll();
      store.close();
    },
  };
}
