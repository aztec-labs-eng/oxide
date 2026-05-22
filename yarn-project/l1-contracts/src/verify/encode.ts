import { type Abi, encodeAbiParameters } from 'viem';

/**
 * ABI-encodes a contract's constructor arguments exactly as a block explorer expects them for source
 * verification (the constructor inputs only, not prefixed with creation bytecode).
 *
 * Uses the constructor's own input descriptors from the ABI, so structs/tuples (e.g. TEEPortal's
 * `_aztec` wiring, TestCertManager's root args) encode correctly from the same argument values that
 * were passed to deployment. Returns `0x` when the contract has no constructor or no inputs.
 */
export function encodeConstructorArgs(abi: Abi, args: readonly unknown[] = []): `0x${string}` {
  const ctor = abi.find(item => item.type === 'constructor');
  const inputs = ctor && 'inputs' in ctor ? ctor.inputs : [];
  if (!inputs || inputs.length === 0) {
    return '0x';
  }
  return encodeAbiParameters(inputs, args as never[]);
}
