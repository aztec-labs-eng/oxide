import { bytes32Schema, packedUserOperationSchema } from '@oxide/l1-contracts';

import { Router } from 'express';
import { z } from 'zod';

import { post } from '../../http.js';
import type { BundlerService } from './bundler_service.js';

const bundleSchema = z.object({ userOp: packedUserOperationSchema });
const receiptSchema = z.object({ userOpHash: bytes32Schema });

export function bundlerRouter(service: BundlerService): Router {
  const router = Router();
  router.get('/info', (_req, res) => {
    res.json(service.getInfo());
  });
  post(router, '/bundle', 'bundle', body => {
    const { userOp } = bundleSchema.parse(body);
    return service.bundle(userOp);
  });
  post(router, '/receipt', 'receipt', async body => {
    const { userOpHash } = receiptSchema.parse(body);
    return { receipt: await service.getReceipt(userOpHash) };
  });
  return router;
}
