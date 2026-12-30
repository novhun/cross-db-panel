import { Router } from 'express';
import type { DbType } from '../adapters/base.adapter.js';
import type { LocalStore } from '../db/localStore.js';
import { toPublicConnection, type AuthService } from '../services/authService.js';
import type { ConnectionManager } from '../services/connectionManager.js';
import { AppError } from '../utils/errors.js';
import { createConnectionSchema, idParams, updateConnectionSchema } from './schemas.js';

export function connectionsRoutes(store: LocalStore, manager: ConnectionManager, auth?: AuthService): Router {
  const router = Router();
  const isSso = () => auth?.options.mode === 'sso';
  const checkEngine = (type: DbType) => {
    if (auth?.options.disabledEngines.includes(type)) {
      throw new AppError(403, 'ENGINE_DISABLED', `Engine "${type}" is disabled on this server`);
    }
  };
  const forbidInSso = () => {
    if (isSso()) throw new AppError(403, 'SSO_FORBIDDEN', 'Managing connections is disabled in SSO mode');
  };

  router.get('/', (req, res) => {
    if (isSso()) {
      const conn = req.authSession?.connection;
      res.json(conn ? [toPublicConnection(conn)] : []);
      return;
    }
    const disabled = new Set(auth?.options.disabledEngines ?? []);
    res.json(store.list().filter((c) => !disabled.has(c.type)));
  });

  router.post('/', (req, res) => {
    forbidInSso();
    const input = createConnectionSchema.parse(req.body);
    checkEngine(input.type);
    res.status(201).json(store.create(input));
  });

  router.post('/test', async (req, res) => {
    forbidInSso();
    const input = createConnectionSchema.parse(req.body);
    checkEngine(input.type);
    res.json({ version: await manager.test({ ...input, id: 'test' }) });
  });

  /** Tests edits to a saved connection, using its saved secrets if none are sent. */
  router.post('/:id/test', async (req, res) => {
    forbidInSso();
    const { id } = idParams.parse(req.params);
    const input = createConnectionSchema.parse(store.mergeSecrets(id, updateConnectionSchema.parse(req.body)));
    checkEngine(input.type);
    res.json({ version: await manager.test({ ...input, id }) });
  });

  router.put('/:id', async (req, res) => {
    forbidInSso();
    const { id } = idParams.parse(req.params);
    const merged = createConnectionSchema.parse(store.mergeSecrets(id, updateConnectionSchema.parse(req.body)));
    checkEngine(merged.type);
    const saved = store.update(id, merged);
    await manager.disconnect(id);
    res.json(saved);
  });

  router.delete('/:id', async (req, res) => {
    forbidInSso();
    const { id } = idParams.parse(req.params);
    store.delete(id);
    await manager.disconnect(id);
    res.status(204).end();
  });

  router.post('/:id/connect', async (req, res) => {
    const { id } = idParams.parse(req.params);
    res.json({ version: await manager.use(id, (adapter) => adapter.ping()) });
  });

  router.post('/:id/disconnect', async (req, res) => {
    await manager.disconnect(idParams.parse(req.params).id);
    res.status(204).end();
  });

  return router;
}
