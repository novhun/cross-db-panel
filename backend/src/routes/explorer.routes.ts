import { Router } from 'express';
import type { ConnectionManager } from '../services/connectionManager.js';
import { browseSchema, databaseQuery, idParams, mutateSchema, objectsQuery, refSchema } from './schemas.js';

export function explorerRoutes(manager: ConnectionManager): Router {
  const router = Router();

  router.get('/:id/databases', async (req, res) => {
    const { id } = idParams.parse(req.params);
    res.json(await manager.use(id, (adapter) => adapter.listDatabases()));
  });

  router.get('/:id/objects', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const { database, search } = objectsQuery.parse(req.query);
    res.json(await manager.use(id, (adapter) => adapter.listObjects(database, search)));
  });

  router.get('/:id/columns', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const { database } = databaseQuery.parse(req.query);
    res.json(await manager.use(id, (adapter) => adapter.listColumns(database)));
  });

  router.get('/:id/structure', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const ref = refSchema.parse(req.query);
    res.json(await manager.use(id, (adapter) => adapter.describe(ref)));
  });

  router.post('/:id/browse', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const { ref, ...options } = browseSchema.parse(req.body);
    res.json(await manager.use(id, (adapter) => adapter.browse(ref, options)));
  });

  router.post('/:id/mutate', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const { ref, changes } = mutateSchema.parse(req.body);
    res.json({ saved: await manager.mutate(id, ref, changes) });
  });

  return router;
}
