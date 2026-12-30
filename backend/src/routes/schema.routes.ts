import { Router } from 'express';
import type { ConnectionManager } from '../services/connectionManager.js';
import {
  alterColumnSchema,
  createDatabaseSchema,
  createObjectSchema,
  dropDatabaseSchema,
  dropObjectSchema,
  idParams,
} from './schemas.js';

export function schemaRoutes(manager: ConnectionManager): Router {
  const router = Router();

  router.post('/:id/databases', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const { name, initialCollection } = createDatabaseSchema.parse(req.body);
    await manager.createDatabase(id, name, initialCollection);
    res.status(201).json({ created: name });
  });

  router.delete('/:id/databases', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const { name } = dropDatabaseSchema.parse(req.body);
    await manager.dropDatabase(id, name);
    res.status(204).end();
  });

  router.post('/:id/objects', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const input = createObjectSchema.parse(req.body);
    await manager.createObject(id, {
      database: input.database,
      name: input.name,
      ...(input.schema !== undefined && { schema: input.schema }),
      ...(input.columns !== undefined && {
        columns: input.columns.map((c) => ({
          name: c.name,
          type: c.type,
          nullable: c.nullable,
          ...(c.primaryKey !== undefined && { primaryKey: c.primaryKey }),
          ...(c.autoIncrement !== undefined && { autoIncrement: c.autoIncrement }),
          ...(c.unique !== undefined && { unique: c.unique }),
          ...(c.defaultValue !== undefined && { defaultValue: c.defaultValue }),
        })),
      }),
      ...(input.redisType !== undefined && { redisType: input.redisType }),
      ...(input.redisValue !== undefined && { redisValue: input.redisValue }),
    });
    res.status(201).json({ created: input.name });
  });

  router.delete('/:id/objects', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const { ref, kind } = dropObjectSchema.parse(req.body);
    await manager.dropObject(id, ref, kind);
    res.status(204).end();
  });

  router.post('/:id/columns', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const { ref, action } = alterColumnSchema.parse(req.body);
    await manager.alterColumn(id, ref, action);
    res.json({ ok: true });
  });

  return router;
}
