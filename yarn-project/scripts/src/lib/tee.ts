import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { Buffer32 } from '@aztec/foundation/buffer';
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { Secp256k1Signer } from '@aztec/foundation/crypto/secp256k1-signer';
import { computeSecretHash } from '@aztec/stdlib/hash';

import { LocalTeeSigner } from '@oxide/tee/signer.js';
import { type BridgeContext, type TeeSigner } from '@oxide/tee/types.js';

import type { Hex } from 'viem';

import { l2TokenAddress, portalAddress, requireEnv } from './env.js';

export async function loadTeeSigner(node: AztecNode): Promise<TeeSigner> {
  const info = await node.getNodeInfo();
  const teeEthPrivateKey = requireEnv('TEE_ETH_PRIVATE_KEY') as Hex;
  const teeGrumpkinPrivateKey = GrumpkinScalar.fromHexString(requireEnv('TEE_GRUMPKIN_PRIVATE_KEY'));
  const grumpkinPub = await Grumpkin.mul(Grumpkin.generator, teeGrumpkinPrivateKey);
  const ecdsaSigner = new Secp256k1Signer(Buffer32.fromString(teeEthPrivateKey));

  const bridgeContext: BridgeContext = {
    l1Portal: EthAddress.fromString(portalAddress()),
    l1ChainId: BigInt(info.l1ChainId),
    l2Bridge: l2TokenAddress(),
    rollupVersion: BigInt(info.rollupVersion),
    constantSecret: Fr.ZERO,
    constantSecretHash: await computeSecretHash(Fr.ZERO),
  };

  return new LocalTeeSigner(teeGrumpkinPrivateKey, grumpkinPub, ecdsaSigner, bridgeContext);
}
