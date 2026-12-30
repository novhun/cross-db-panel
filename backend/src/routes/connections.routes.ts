import { Router } from 'express';
import type { LocalStore } from '../db/localStore.js';
import type { ConnectionManager } from '../services/connectionManager.js';
import { createConnectionSchema, idParams, updateConnectionSchema } from './schemas.js';

export function connectionsRoutes(store: LocalStore, manager: ConnectionManager): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.json(store.list());
  });

  router.post('/', (req, res) => {
    res.status(201).json(store.create(createConnectionSchema.parse(req.body)));
  });

  router.post('/test', async (req, res) => {
    const input = createConnectionSchema.parse(req.body);
    res.json({ version: await manager.test({ ...input, id: 'test' }) });
  });

  /** Tests edits to a saved connection, using its saved secrets if none are sent. */
  router.post('/:id/test', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const input = createConnectionSchema.parse(store.mergeSecrets(id, updateConnectionSchema.parse(req.body)));
    res.json({ version: await manager.test({ ...input, id }) });
  });

  router.put('/:id', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const merged = createConnectionSchema.parse(store.mergeSecrets(id, updateConnectionSchema.parse(req.body)));
    const saved = store.update(id, merged);
    await manager.disconnect(id);
    res.json(saved);
  });

  router.delete('/:id', async (req, res) => {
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
