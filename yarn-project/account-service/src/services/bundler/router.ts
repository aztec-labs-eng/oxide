import { addressSchema, packedUserOperationSchema } from '@oxide/l1-contracts';

import { Router } from 'express';
import { z } from 'zod';

import { post } from '../../http.js';
import type { BundlerService } from './bundler_service.js';

const deploySchema = z.object({ bootstrap: addressSchema });
const bundleSchema = z.object({ userOp: packedUserOperationSchema });

export function bundlerRouter(service: BundlerService): Router {
  const router = Router();
  router.get('/info', (_req, res) => {
    res.json(service.getInfo());
  });
  post(router, '/deploy', body => {
    const { bootstrap } = deploySchema.parse(body);
    return service.deploy(bootstrap);
  });
  post(router, '/bundle', body => {
    const { userOp } = bundleSchema.parse(body);
    return service.bundle(userOp);
  });
  return router;
}
