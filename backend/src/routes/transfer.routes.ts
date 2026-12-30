import { Router } from 'express';
import type { TransferService } from '../services/transferService.js';
import { convertExportSchema, idParams, liveTransferSchema } from './schemas.js';

export function transferRoutes(transfer: TransferService): Router {
  const router = Router();

  router.post('/connections/:id/convert', async (req, res) => {
    const { id } = idParams.parse(req.params);
    const body = convertExportSchema.parse(req.body);
    const { packaged, stats } = await transfer.convertAndExport({
      sourceConnectionId: id,
      sourceDatabase: body.database,
      targetType: body.targetType,
      ...(body.targetDatabase !== undefined && { targetDatabase: body.targetDatabase }),
      format: body.format,
      includeSchema: body.includeSchema,
      includeData: body.includeData,
      dropExisting: body.dropExisting,
      ...(body.objects !== undefined && { objects: body.objects }),
    });
    res.setHeader('Content-Type', packaged.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${packaged.filename.replace(/"/g, '')}"`);
    res.setHeader('X-Backup-Objects', String(stats.objects));
    res.setHeader('X-Backup-Records', String(stats.records));
    res.send(packaged.data);
  });

  router.post('/transfer', async (req, res) => {
    const body = liveTransferSchema.parse(req.body);
    const result = await transfer.transferLive({
      sourceConnectionId: body.sourceConnectionId,
      sourceDatabase: body.sourceDatabase,
      targetConnectionId: body.targetConnectionId,
      targetDatabase: body.targetDatabase,
      includeSchema: body.includeSchema,
      includeData: body.includeData,
      dropExisting: body.dropExisting,
      continueOnError: body.continueOnError,
      ...(body.objects !== undefined && { objects: body.objects }),
    });
    res.json(result);
  });

  return router;
}
