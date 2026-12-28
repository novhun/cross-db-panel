import { Router } from 'express';
import type { ConnectionManager } from '../services/connectionManager.js';
import type { QueryRunner } from '../services/queryRunner.js';
import { idParams, queryIdParams, querySchema } from './schemas.js';

export function queryRoutes(manager: ConnectionManager, runner: QueryRunner): Router {
  const router = Router();

  /** A failed query is a normal outcome: the response holds the error and what ran before it. */
  router.post('/connections/:id/query', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const request = querySchema.parse(req.body);
    const clientGone = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) clientGone.abort();
    });
    res.json(await manager.use(id, (adapter) => runner.run(adapter, request, clientGone.signal)));
  });

  router.post('/queries/:queryId/cancel', (req, res) => {
    res.json({ cancelled: runner.cancel(queryIdParams.parse(req.params).queryId) });
  });

  return router;
}
