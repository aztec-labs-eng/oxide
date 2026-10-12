import { SchnorrAccountContract } from '@aztec-labs/accounts/schnorr';
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { FeeJuicePaymentMethodWithClaim } from '@aztec-labs/aztec.js/fee';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import { getContractInstanceFromInstantiationParams } from '@aztec-labs/stdlib/contract';
import { computeSiloedPrivateInitializationNullifier } from '@aztec-labs/stdlib/hash';
import { deriveKeys } from '@aztec-labs/stdlib/keys';

import { PasskeyTestEmbeddedWallet } from '@oxide/deploy-lib/passkey_test_account/index.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { isDeepStrictEqual } from 'node:util';

import { bridgeAccount } from './bridge.js';
import type { DesiredContext } from './context.js';
import { applyL2Tuple, l2TokenResourceId, readL2Tuple, recordInstance } from './l2_tuple.js';
import type { Json } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';
import { secretField } from './secrets.js';

/** The Schnorr account that a managed label deploys for an L2 account secret and salt. */
export async function labelAccountInstance(secret: Fr, salt: Fr) {
  const signingKey = deriveSchnorrSigningKey(secret);
  const accountContract = new SchnorrAccountContract(signingKey);
  const init = await accountContract.getInitializationFunctionAndArgs();
  const instance = await getContractInstanceFromInstantiationParams(await accountContract.getContractArtifact(), {
    salt,
    publicKeys: (await deriveKeys(secret)).publicKeys,
    constructorArtifact: init?.constructorName,
    constructorArgs: init?.constructorArgs,
    immutablesHash: await accountContract.getImmutablesHash(),
  });
  return { signingKey, instance };
}

export async function addL2Resources(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  networkId: string,
  portalFactoryId: string | undefined,
) {
  const { node, l2, config, version } = label;
  let walletPromise: Promise<PasskeyTestEmbeddedWallet> | undefined;
  const wallet = () =>
    (walletPromise ??= PasskeyTestEmbeddedWallet.create(node, {
      ephemeral: true,
      pxe: { proverEnabled: label.info.realProofs },
    }));
  const accounts = new Map<
    string,
    {
      id: string;
      address: AztecAddress;
      load: () => Promise<{ wallet: PasskeyTestEmbeddedWallet; address: AztecAddress }>;
    }
  >();
  for (const role of ['operator', 'resolver'] as const) {
    const desired = config[role];
    const key = await context.secret(desired.key);
    const secret = secretField(key);
    const salt = Fr.fromHexString(desired.salt);
    const { signingKey, instance } = await labelAccountInstance(secret, salt);
    const initialized = async () =>
      Boolean(
        await node.getNullifierMembershipWitness(
          'latest',
          await computeSiloedPrivateInitializationNullifier(instance.address, instance.initializationHash),
        ),
      );
    const record = recordInstance(instance);
    const id = resources.add({
      declaration: {
        id: `labels/${version}/accounts/${role}`,
        kind: 'l2-account',
        operation: 'converge',
        dependencies: [networkId],
        inputs: {
          instance: { ...record },
          key: key.identity,
          initialFeeJuice: desired.feeJuiceAmount,
          fundingAttempt: desired.fundingAttempt,
        },
      },
      observe: async () => {
        const live = await node.getContract(instance.address);
        const complete = await initialized();
        if (!complete) {
          await bridgeAccount(
            context,
            label,
            instance.address.toString(),
            BigInt(desired.feeJuiceAmount),
            desired.fundingAttempt,
            true,
          );
        }
        const balance = await getFeeJuiceBalance(instance.address, node);
        const mismatch = live && !isDeepStrictEqual(recordInstance(live), record);
        return {
          state: {
            published: Boolean(live),
            initialized: complete,
            instance: live ? { ...recordInstance(live) } : null,
          },
          complete: complete && !mismatch,
          recoveryStates: [{ published: true, initialized: false, instance: { ...record } }],
          ...(mismatch
            ? { blocked: `The ${role} account has a different instance.` }
            : complete && balance === 0n
              ? {
                  blocked: `The ${role} account has no fee juice. Fund this existing account before applying L2 changes.`,
                }
              : {}),
          delta: {
            address: instance.address.toString(),
            feeJuiceBalance: String(balance),
            initialFunding: complete ? '0' : desired.feeJuiceAmount,
          },
        };
      },
      apply: async () => {
        if (await initialized()) {
          return;
        }
        const w = await wallet();
        const account = await w.createSchnorrAccount(secret, salt, signingKey);
        if (!account.address.equals(instance.address)) {
          throw new Error('The wallet account differs from the planned account.');
        }
        const claim = await bridgeAccount(
          context,
          label,
          instance.address.toString(),
          BigInt(desired.feeJuiceAmount),
          desired.fundingAttempt,
        );
        await waitForL1ToL2MessageReady(node, Fr.fromHexString(claim.messageHash), { timeoutSeconds: 30 * 60 });
        const paymentMethod = new FeeJuicePaymentMethodWithClaim(instance.address, {
          claimAmount: BigInt(claim.claimAmount),
          claimSecret: Fr.fromHexString(claim.claimSecret),
          messageLeafIndex: BigInt(claim.messageLeafIndex),
        });
        await (await account.getDeployMethod()).send({ from: NO_FROM, fee: { paymentMethod } });
        if (!(await initialized())) {
          throw new Error('The L2 account has no initialization nullifier after deployment.');
        }
      },
    });
    accounts.set(role, {
      id,
      address: instance.address,
      load: async () => {
        const w = await wallet();
        const account = await w.createSchnorrAccount(secret, salt, signingKey);
        if (!account.address.equals(instance.address)) {
          throw new Error('The wallet account differs from the plan.');
        }
        return { wallet: w, address: account.address };
      },
    });
  }
  const operator = accounts.get('operator')!;
  const ids = { tokens: {} as Record<string, string>, broadcaster: `labels/${version}/l2/broadcaster` };
  for (const token of label.tokens) {
    const inputs: Json = { instance: { ...token.l2.token.instance }, immutables: { ...token.l2.inputs } };
    ids.tokens[token.name] = resources.add({
      declaration: {
        id: l2TokenResourceId(version, token.name),
        kind: 'l2-contract',
        operation: 'converge',
        // The token commits to the predicted portal address, so it waits until the factory is known to deploy there.
        dependencies: portalFactoryId ? [operator.id, portalFactoryId] : [operator.id],
        inputs,
      },
      observe: async () => {
        const live = await readL2Tuple(node, token.l2);
        return {
          state: { published: live.tokenPublished, locked: live.tokenLocked },
          recoveryStates: [{ published: true, locked: false }],
          complete: live.tokenLocked,
          delta: inputs,
        };
      },
      apply: async () => {
        await applyL2Tuple(node, token.l2, await operator.load(), ['token']);
      },
    });
  }
  // Every token's tuple predicts the one broadcaster of the deployment env; the primary token's record names it.
  const broadcaster: Json = { instance: { ...l2.broadcaster.instance } };
  resources.add({
    declaration: {
      id: ids.broadcaster,
      kind: 'l2-contract',
      operation: 'converge',
      dependencies: [operator.id],
      inputs: broadcaster,
    },
    observe: async () => {
      const live = await readL2Tuple(node, l2);
      return { state: live.broadcasterPublished, complete: live.broadcasterPublished, delta: broadcaster };
    },
    apply: async () => {
      await applyL2Tuple(node, l2, await operator.load(), ['broadcaster']);
    },
  });
  return {
    ids,
    accounts,
    close: async () => {
      if (walletPromise) {
        await (await walletPromise).stop();
      }
    },
  };
}

/**
 * Reads each L2 token of the label without deploying it, for a graph without L2 resources. Each is complete once
 * its token is locked.
 */
export function addL2TokenObservations(
  resources: Resources,
  label: Pick<ResolvedLabel, 'node' | 'version' | 'tokens'>,
  networkId: string,
): string[] {
  const { node, version } = label;
  return label.tokens.map(token => {
    const inputs: Json = { instance: { ...token.l2.token.instance } };
    return resources.add({
      declaration: {
        id: l2TokenResourceId(version, token.name),
        kind: 'external',
        operation: 'read',
        dependencies: [networkId],
        inputs,
      },
      observe: async () => {
        const live = await readL2Tuple(node, token.l2);
        return {
          state: { published: live.tokenPublished, locked: live.tokenLocked },
          complete: live.tokenLocked,
          delta: inputs,
        };
      },
    });
  });
}
