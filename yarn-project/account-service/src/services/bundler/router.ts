import { addressSchema, hexSchema, packedUserOperationSchema, r1KeyArgSchema } from '@oxide/l1-contracts';

import { Router } from 'express';
import type { Hex } from 'viem';
import { z } from 'zod';

import { post } from '../../http.js';
import type { BundlerService } from './bundler_service.js';

const bootstrapSchema = z.object({
  bootstrap: addressSchema,
  r1Key: r1KeyArgSchema,
  metadata: hexSchema.default('0x' as Hex),
  upgradeSignature: hexSchema,
});
const bundleSchema = z.object({ userOp: packedUserOperationSchema });

export function bundlerRouter(service: BundlerService): Router {
  const router = Router();
  router.get('/info', (_req, res) => {
    res.json(service.getInfo());
  });
  post(router, '/bootstrap', body => {
    const { bootstrap, r1Key, metadata, upgradeSignature } = bootstrapSchema.parse(body);
    return service.bootstrap(bootstrap, r1Key, metadata, upgradeSignature);
  });
  post(router, '/bundle', body => {
    const { userOp } = bundleSchema.parse(body);
    return service.bundle(userOp);
  });
  return router;
}
