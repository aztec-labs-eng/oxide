import { addressSchema, bytes32Schema } from '@oxide/l1-contracts';

import { Router } from 'express';
import { z } from 'zod';

import { post } from '../../http.js';
import type { DomainSignerService } from './domain_signer_service.js';

const nameSignSchema = z.object({
  nameHash: bytes32Schema,
  userAddress: addressSchema,
});

export function domainRouter(service: DomainSignerService): Router {
  const router = Router();
  router.get('/info', (_req, res) => {
    res.json(service.getInfo());
  });
  post(router, '/sign', 'sign_name', async body => {
    const { nameHash, userAddress } = nameSignSchema.parse(body);
    const result = await service.signName(nameHash, userAddress);
    return { signature: result.signature, nonce: result.nonce.toString(), deadline: result.deadline.toString() };
  });
  return router;
}
