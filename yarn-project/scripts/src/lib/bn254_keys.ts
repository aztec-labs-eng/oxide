import type { G1PointArg, G2PointArg } from '@oxide/l1-contracts';

import { bn254, bn254_Fr as bn254Fr } from '@noble/curves/bn254';
import { type Hex, hexToBigInt } from 'viem';

export function deriveBn254KeyPair(scalar: Hex): { bn254KeyG1: G1PointArg; bn254KeyG2: G2PointArg } {
  const a = hexToBigInt(scalar);
  if (a <= 0n || a >= bn254Fr.ORDER) {
    throw new Error('resolver BN254 key is not a canonical non-zero scalar');
  }
  const a1 = bn254.G1.ProjectivePoint.BASE.multiply(a).toAffine();
  const a2 = bn254.G2.ProjectivePoint.BASE.multiply(a).toAffine();
  return {
    bn254KeyG1: { x: a1.x, y: a1.y },
    bn254KeyG2: { xIm: a2.x.c1, xRe: a2.x.c0, yIm: a2.y.c1, yRe: a2.y.c0 },
  };
}
