import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { FeeJuiceContract } from '@aztec/noir-contracts.js/FeeJuice';
import { siloNullifier } from '@aztec/stdlib/hash';
import { computeFeeJuiceMessageNullifier } from '@aztec/stdlib/messaging';

import type { FeeJuicePendingClaim } from '@oxide/deploy-lib/fee_juice.js';

import { bridgeAccount } from './bridge.js';
import type { DesiredContext } from './context.js';
import type { addL2Resources } from './l2_resources.js';
import { type Json, digest, json } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';

export interface ClaimFpcStatus {
  published: boolean;
  initialized: boolean;
  configurationHash: string | null;
}

export function addClaimFpc(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  options: {
    operator: Awaited<ReturnType<typeof addL2Resources>>['accounts'] extends Map<string, infer T> ? T : never;
    dependencies: string[];
    inputs: Json;
    configurationHash: string;
    run: (operation: 'inspect' | 'deploy' | 'configure') => Promise<ClaimFpcStatus>;
  },
): string[] {
  const frontend = context.spec.zkMoney!;
  const config = frontend.claimFpc!;
  const prefix = `labels/${label.version}/claim-fpc`;
  const guard = digest(options.inputs);
  const contract = resources.add({
    declaration: {
      id: `${prefix}/contract`,
      kind: 'l2-contract',
      operation: 'converge',
      dependencies: [...options.dependencies, options.operator.id].sort(),
      inputs: options.inputs,
    },
    observe: async () => {
      const current = await options.run('inspect');
      return {
        state: { published: current.published, initialized: current.initialized },
        complete: current.published && current.initialized,
        recoveryStates: [{ published: true, initialized: false }],
        applyGuard: guard,
        delta: { address: label.inputs.fpcBeneficiary },
      };
    },
    apply: async () => {
      await options.run('deploy');
    },
  });
  const configuration = resources.add({
    declaration: {
      id: `${prefix}/configuration`,
      kind: 'l2-binding',
      operation: 'converge',
      dependencies: [contract],
      inputs: { configurationHash: options.configurationHash },
    },
    observe: async () => {
      const current = await options.run('inspect');
      if (current.configurationHash !== null && current.configurationHash !== options.configurationHash) {
        throw new Error('The live ClaimFPC has another immutable configuration.');
      }
      return {
        state: current.configurationHash,
        complete: current.configurationHash === options.configurationHash,
        applyGuard: guard,
        delta: { configurationHash: options.configurationHash },
      };
    },
    apply: async () => {
      await options.run('configure');
    },
  });
  const bridge = (readOnly: boolean) =>
    readOnly
      ? bridgeAccount(
          context,
          label,
          label.inputs.fpcBeneficiary,
          BigInt(config.feeJuiceAmount),
          config.fundingAttempt,
          true,
        )
      : bridgeAccount(
          context,
          label,
          label.inputs.fpcBeneficiary,
          BigInt(config.feeJuiceAmount),
          config.fundingAttempt,
        );
  const consumed = async (claim: FeeJuicePendingClaim) => {
    const { feeJuice } = await label.node.getProtocolContractAddresses();
    const nullifier = await siloNullifier(
      feeJuice,
      await computeFeeJuiceMessageNullifier(Fr.fromHexString(claim.messageHash), Fr.fromHexString(claim.claimSecret)),
    );
    return Boolean(await label.node.getNullifierMembershipWitness('latest', nullifier));
  };
  const funding = resources.add({
    declaration: {
      id: `${prefix}/funding`,
      kind: 'l2-binding',
      operation: 'converge',
      dependencies: [configuration, options.operator.id],
      inputs: json({
        recipient: label.inputs.fpcBeneficiary,
        amount: config.feeJuiceAmount,
        attempt: config.fundingAttempt,
      }),
    },
    observe: async () => {
      const claim = await bridge(true);
      const complete = claim ? await consumed(claim) : false;
      return {
        state: complete,
        complete,
        delta: { recipient: label.inputs.fpcBeneficiary, amount: config.feeJuiceAmount },
      };
    },
    apply: async () => {
      const claim = (await bridge(false))!;
      if (await consumed(claim)) {
        return;
      }
      await waitForL1ToL2MessageReady(label.node, Fr.fromHexString(claim.messageHash), { timeoutSeconds: 30 * 60 });
      const { wallet, address } = await options.operator.load();
      const { feeJuice } = await label.node.getProtocolContractAddresses();
      await FeeJuiceContract.at(feeJuice, wallet)
        .methods.claim(
          AztecAddress.fromStringUnsafe(label.inputs.fpcBeneficiary),
          BigInt(claim.claimAmount),
          Fr.fromHexString(claim.claimSecret),
          new Fr(BigInt(claim.messageLeafIndex)),
        )
        .send({ from: address });
    },
  });
  return [contract, configuration, funding];
}
