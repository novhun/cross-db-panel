import express, { Router } from 'express';
import type { ConnectionManager } from '../services/connectionManager.js';
import { packageBackup } from '../utils/backup.js';
import { badRequest } from '../utils/errors.js';
import { backupSchema, idParams, restoreQuerySchema } from './schemas.js';

export function backupRoutes(manager: ConnectionManager): Router {
  const router = Router();
  const rawUpload = express.raw({
    type: ['application/octet-stream', 'application/zip', 'application/gzip', 'application/sql', 'text/plain', 'text/sql'],
    limit: '100mb',
  });

  router.post('/:id/backup', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const { format, ...options } = backupSchema.parse(req.body);
    const payload = await manager.backup(id, {
      database: options.database,
      includeSchema: options.includeSchema,
      includeData: options.includeData,
      dropExisting: options.dropExisting,
      ...(options.objects !== undefined && { objects: options.objects }),
    });
    const packaged = packageBackup(payload, format);
    res.setHeader('Content-Type', packaged.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${packaged.filename.replace(/"/g, '')}"`);
    res.setHeader('X-Backup-Objects', String(payload.stats.objects));
    res.setHeader('X-Backup-Records', String(payload.stats.records));
    res.send(packaged.data);
  });

  router.post('/:id/restore', rawUpload, async (req, res) => {
    const { id } = idParams.parse(req.params);
    const query = restoreQuerySchema.parse(req.query);
    let data: Buffer;
    if (Buffer.isBuffer(req.body)) {
      data = req.body;
    } else if (typeof req.body === 'string') {
      data = Buffer.from(req.body, 'utf8');
    } else if (req.body && typeof req.body === 'object' && Object.keys(req.body as object).length > 0) {
      data = Buffer.from(JSON.stringify(req.body), 'utf8');
    } else {
      throw badRequest('Upload a backup file in the request body');
    }
    const result = await manager.restore(id, {
      database: query.database,
      filename: query.filename,
      data,
      continueOnError: query.continueOnError,
      dropExisting: query.dropExisting,
    });
    res.json(result);
  });

  return router;
}
