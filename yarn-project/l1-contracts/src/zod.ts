import { type Hex, getAddress, isHex } from 'viem';
import { z } from 'zod';

export const bytes32Schema = z
  .string()
  .refine(s => isHex(s) && s.length === 66, 'must be a 32-byte hex string')
  .transform(s => s as Hex);

export const addressSchema = z
  .string()
  .refine(s => {
    try {
      getAddress(s);
      return true;
    } catch {
      return false;
    }
  }, 'must be an address')
  .transform(s => getAddress(s));
