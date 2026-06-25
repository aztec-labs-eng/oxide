import { type Address, type Hex, getAddress, hexToBytes, isHex } from 'viem';

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`missing required env var: ${name}`);
  }
  return value;
}

export function optionalEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === '' ? undefined : value;
}

export function requireNumber(name: string): number {
  const n = Number(requireEnv(name));
  if (!Number.isFinite(n)) {
    throw new Error(`${name} must be a number`);
  }
  return n;
}

export function requireAddress(name: string): Address {
  return getAddress(requireEnv(name));
}

export function requireHex32(name: string): Hex {
  const value = requireEnv(name);
  if (!isHex(value) || hexToBytes(value).length !== 32) {
    throw new Error(`${name} must be a 32-byte hex string`);
  }
  return value;
}
