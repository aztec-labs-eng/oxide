import { packedUserOperationSchema } from '@oxide/l1-contracts';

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
  post(router, '/sponsor', 'sponsor', async body => {
    const { userOp } = sponsorSchema.parse(body);
    const s = await service.sponsor(userOp);
    return {
      accountGasLimits: s.accountGasLimits,
      preVerificationGas: s.preVerificationGas.toString(),
      gasFees: s.gasFees,
      paymasterAndData: s.paymasterAndData,
      validUntil: s.validUntil.toString(),
      validAfter: s.validAfter.toString(),
    };
  });
  return router;
}
