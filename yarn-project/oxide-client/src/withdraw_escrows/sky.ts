import type { EthAddress } from '@aztec/foundation/eth-address';

import { type SkyEscrowArgs, type SkyRoute, encodeSkyEscrowArgs, encodeSkyEscrowDeploy } from '@oxide/l1-contracts';

import type { Hex } from 'viem';

import { type EscrowWithdrawal, type EscrowWithdrawalArgs, buildEscrowWithdrawal } from './escrow_withdrawal.js';

export interface SkyEscrowWithdrawalArgs extends EscrowWithdrawalArgs {
  skyEscrowFactory: EthAddress;
  route: SkyRoute;
  /** The secret hash of the deposit the escrow makes into the destination portal. */
  recipientCommitment: Hex;
}

export type SkyEscrowWithdrawal = EscrowWithdrawal<SkyEscrowArgs>;

/** Builds the withdrawal to a counterfactual `SkyEscrow`, and the L1 operation that deploys it and runs its route. */
export function buildSkyEscrowWithdrawal(args: SkyEscrowWithdrawalArgs): SkyEscrowWithdrawal {
  return buildEscrowWithdrawal(
    ({ nonce, recoveryCommitment }) => {
      const escrowArgs: SkyEscrowArgs = {
        route: args.route,
        recipientCommitment: args.recipientCommitment,
        recoveryCommitment,
        relayerTip: args.relayerTip,
        nonce,
      };
      return {
        escrowArgs,
        encodedArgs: encodeSkyEscrowArgs(escrowArgs),
        deployCalldata: encodeSkyEscrowDeploy(escrowArgs),
      };
    },
    { args, factory: args.skyEscrowFactory },
  );
}
