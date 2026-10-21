import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type PublicClient,
  parseAbi,
} from 'viem';

const PORTAL_GETTER_ABI = parseAbi(['function PORTAL() view returns (address)']);

/**
 * Reads the portal that an L1 operation target forwards exits to: the address that the target names in `PORTAL()`,
 * such as the withdrawal subsidy of a withdrawal executor, which forwards an exit to its portal and pays the relayer's
 * gas. The relayer sends the exit call to the target. The simulation and the OperationExecutor's payout check protect
 * the relayer from a target that does not forward the exit or does not pay.
 */
export class ExitPortals {
  /**
   * The portal of each target that named one. A target's `PORTAL()` cannot change, so the answer holds. Only targets
   * that name a portal are kept, so a target without `PORTAL()` costs one read each time.
   */
  readonly #portals = new Map<string, EthAddress>();

  constructor(private readonly client: Pick<PublicClient, 'readContract'>) {}

  /**
   * The portal that `target` names in `PORTAL()`, or undefined when the target has no `PORTAL()`. Throws when the read
   * fails for another reason than the target: the answer is unknown, so the caller tries again later.
   */
  async forwardedPortal(target: EthAddress): Promise<EthAddress | undefined> {
    const key = target.toString().toLowerCase();
    const known = this.#portals.get(key);
    if (known) {
      return known;
    }
    let portal: EthAddress;
    try {
      portal = EthAddress.fromString(
        await this.client.readContract({ address: target.toString(), abi: PORTAL_GETTER_ABI, functionName: 'PORTAL' }),
      );
    } catch (error) {
      if (isTargetAnswer(error)) {
        return undefined;
      }
      throw error;
    }
    this.#portals.set(key, portal);
    return portal;
  }
}

/** The L1 targets that settle the exits of one portal: the portal itself, and each contract that forwards to it. */
export class ExitTargets {
  constructor(
    private readonly exitPortals: Pick<ExitPortals, 'forwardedPortal'>,
    private readonly portal: EthAddress,
  ) {}

  /** Whether `target` settles the exits of the portal. Throws as {@link ExitPortals.forwardedPortal} does. */
  async settlesExits(target: EthAddress): Promise<boolean> {
    if (target.equals(this.portal)) {
      return true;
    }
    return (await this.exitPortals.forwardedPortal(target))?.equals(this.portal) ?? false;
  }
}

/** A revert or an empty return comes from the target itself: it has no `PORTAL()`. */
function isTargetAnswer(error: unknown): boolean {
  return (
    error instanceof BaseError &&
    error.walk(
      cause => cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError,
    ) !== null
  );
}
