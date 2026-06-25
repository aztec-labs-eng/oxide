import { packedUserOperationSchema, userOpToJson } from '@oxide/l1-contracts';

import { Router } from 'express';
import { z } from 'zod';

import { post } from '../../http.js';
import type { PaymasterService } from './paymaster_service.js';

const sponsorSchema = z.object({ userOp: packedUserOperationSchema });

export function paymasterRouter(service: PaymasterService): Router {
  const router = Router();
  router.get('/info', (_req, res) => {
    res.json(service.getInfo());
  });
  post(router, '/sponsor', async body => {
    const { userOp } = sponsorSchema.parse(body);
    const result = await service.sponsor(userOp);
    return {
      userOp: userOpToJson(result.userOp),
      userOpHash: result.userOpHash,
      validUntil: result.validUntil.toString(),
      validAfter: result.validAfter.toString(),
    };
  });
  return router;
}
