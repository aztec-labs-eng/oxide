import { SchnorrAccountContract } from '@aztec/accounts/schnorr';
import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { FeeJuicePaymentMethodWithClaim } from '@aztec/aztec.js/fee';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { getContractInstanceFromInstantiationParams } from '@aztec/stdlib/contract';
import { computeSiloedPrivateInitializationNullifier } from '@aztec/stdlib/hash';
import { deriveKeys } from '@aztec/stdlib/keys';

import { PasskeyTestEmbeddedWallet } from '@oxide/deploy-lib/passkey_test_account/index.js';
import { OxidePortalAbi } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { isDeepStrictEqual } from 'node:util';
import type { Address, Hex } from 'viem';

import { bridgeAccount } from './bridge.js';
import type { DesiredContext } from './context.js';
import { type L2Portal, applyL2Tuple, readL2Tuple, recordInstance } from './l2_tuple.js';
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
  l1PortalId: string,
  networkId: string,
) {
  const { node, l2, config, version } = label;
  const deployerKey = await context.secret(context.spec.l1.deployer.key);
  const chain = createEthereumChain([context.rpc.value()], Number(context.spec.l1.chainId)).chainInfo;
  const l1Client = createExtendedL1Client([context.rpc.value()], deployerKey.value() as Hex, chain);
  const portal = new OxidePortalContract(l1Client, l2.inputs.portal as Address);
  let walletPromise: Promise<PasskeyTestEmbeddedWallet> | undefined;
  const wallet = () =>
    (walletPromise ??= PasskeyTestEmbeddedWallet.create(node, {
      ephemeral: true,
      pxe: { proverEnabled: label.info.realProofs },
    }));
  const readPortal: L2Portal = {
    initialize: (...args) => portal.initialize(...args),
    isInitialized: async () => {
      const code = await context.client.getCode({ address: l2.inputs.portal as Address });
      return code && code !== '0x' ? portal.isInitialized() : false;
    },
    getL2Portal: async () => {
      const code = await context.client.getCode({ address: l2.inputs.portal as Address });
      return code && code !== '0x' ? portal.getL2Portal() : AztecAddress.ZERO;
    },
  };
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
  const status = () => readL2Tuple(node, readPortal, l2);
  const ids = {
    token: `labels/${version}/l2/token`,
    broadcaster: `labels/${version}/l2/broadcaster`,
    portal: `labels/${version}/bindings/l2-token`,
  };
  for (const kind of ['token', 'broadcaster', 'portal'] as const) {
    const inputs: Json =
      kind === 'portal'
        ? { portal: l2.inputs.portal, token: l2.token?.instance.address ?? null }
        : {
            instance: l2[kind] && { ...l2[kind].instance },
            ...(kind === 'token' ? { immutables: { ...l2.inputs } } : {}),
          };
    resources.add({
      declaration: {
        id: ids[kind],
        kind: kind === 'portal' ? 'l1-binding' : 'l2-contract',
        operation: 'converge',
        dependencies: kind === 'portal' ? [l1PortalId, ids.token] : [operator.id],
        inputs,
      },
      observe: async () => {
        if (kind !== 'broadcaster' && !l2.token) {
          return {
            state: null,
            complete: false,
            blocked: 'Build the enclave artifact before deploying the L2 token.',
            delta: inputs,
          };
        }
        const live = await status();
        const portalCode =
          kind === 'portal' && !live.portalInitialized
            ? await context.client.getCode({ address: l2.inputs.portal as Address })
            : undefined;
        const owner =
          portalCode && portalCode !== '0x'
            ? (
                await context.client.readContract({
                  address: l2.inputs.portal as Address,
                  abi: OxidePortalAbi,
                  functionName: 'owner',
                })
              ).toLowerCase()
            : context.spec.l1.deployer.address;
        const state =
          kind === 'token'
            ? { published: live.tokenPublished, locked: live.tokenLocked }
            : kind === 'portal'
              ? live.portalInitialized
              : live.broadcasterPublished;
        return {
          state,
          ...(kind === 'token' ? { recoveryStates: [{ published: true, locked: false }] } : {}),
          ...(kind === 'portal' && !live.portalInitialized && owner !== context.spec.l1.deployer.address
            ? { blocked: `The portal owner ${owner} differs from the configured signer.` }
            : {}),
          complete:
            kind === 'token'
              ? live.tokenLocked
              : kind === 'portal'
                ? live.portalInitialized
                : live.broadcasterPublished,
          delta: inputs,
        };
      },
      apply: async () => {
        await applyL2Tuple(node, readPortal, l2, await operator.load(), [kind]);
      },
    });
  }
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
