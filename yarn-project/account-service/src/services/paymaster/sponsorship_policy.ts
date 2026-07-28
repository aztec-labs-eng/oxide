import { AccountRegistryAbi, OxideAccountAbi, type PackedUserOperation, decodeExecuteBatch } from '@oxide/l1-contracts';

import {
  type Abi,
  type AbiFunction,
  type Address,
  type Hex,
  getAbiItem,
  isAddressEqual,
  slice,
  toFunctionSelector,
} from 'viem';

import { HttpError } from '../../errors.js';

/**
 * What the paymaster signer is willing to pay for. The on-chain paymaster checks only that the sponsorship is
 * signed and bundled by an allowed bundler, so this is the only thing standing between the deposit and an
 * arbitrary caller-supplied operation.
 */
export type SponsorshipPolicy = {
  /** AccountRegistry whose user-scoped writes are sponsorable. */
  accountRegistry: Address;
  /** Cap on calls per batch. */
  maxCallsPerOp: number;
};

/** Account self-management, reached as `target == sender`. */
const ACCOUNT_FUNCTIONS = ['addAuthKey', 'removeAuthKey', 'setData'] as const;

/**
 * The `msg.sender`-gated registry writes that act on the caller's own user record. Resolver-scoped writes and
 * `transferDomainOwnership` are absent: they are not user account operations.
 */
const REGISTRY_FUNCTIONS = [
  'userSignup',
  'updateUserL2Address',
  'updateUserNameHash',
  'updateUserStealthPublicKey',
  'updateUserResolver',
] as const;

function selectorsOf(abi: Abi, names: readonly string[]): Set<Hex> {
  return new Set(
    names.map(name => {
      const item = getAbiItem({ abi, name });
      if (!item) {
        throw new Error(`${name} is absent from the ABI`);
      }
      return toFunctionSelector(item as AbiFunction);
    }),
  );
}

const ACCOUNT_SELECTORS = selectorsOf(OxideAccountAbi as Abi, ACCOUNT_FUNCTIONS);
const REGISTRY_SELECTORS = selectorsOf(AccountRegistryAbi as Abi, REGISTRY_FUNCTIONS);

function reject(reason: string): never {
  throw new HttpError(403, `not sponsorable: ${reason}`);
}

/**
 * Throws unless `op` is one of the operations we sponsor: an ERC-7821 batch whose every call moves no value and
 * targets either the sender's own account or the registry, with a selector allowed for that target.
 *
 * Restricting `callData` to `execute` is not itself the check — `execute` dispatches an arbitrary
 * `(target, value, data)` array, so the decision is made per call inside the batch. Pinning the outer selector
 * only guarantees the batch decodes into a known shape.
 */
export function assertSponsorable(op: PackedUserOperation, policy: SponsorshipPolicy): void {
  let calls;
  try {
    calls = decodeExecuteBatch(op.callData);
  } catch (err) {
    reject((err as Error).message);
  }

  if (calls.length === 0) {
    reject('empty batch');
  }
  if (calls.length > policy.maxCallsPerOp) {
    reject(`${calls.length} calls exceeds the ${policy.maxCallsPerOp}-call limit`);
  }

  for (const [i, call] of calls.entries()) {
    if (call.value !== 0n) {
      reject(`call ${i} moves ${call.value} wei`);
    }
    if (call.data.length < 10) {
      reject(`call ${i} carries no selector`);
    }
    const selector = slice(call.data, 0, 4);
    const isSelf = isAddressEqual(call.target, op.sender);
    const isRegistry = isAddressEqual(call.target, policy.accountRegistry);
    if (!isSelf && !isRegistry) {
      reject(`call ${i} targets ${call.target}`);
    }
    // A self-call to `execute` would nest a batch past these checks, so the selector is gated either way.
    const allowed = isSelf ? ACCOUNT_SELECTORS : REGISTRY_SELECTORS;
    if (!allowed.has(selector)) {
      reject(`call ${i} selector ${selector} is not allowed on ${isSelf ? 'the account' : 'the registry'}`);
    }
  }
}
