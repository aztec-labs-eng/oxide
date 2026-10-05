import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { Wallet } from '@aztec/aztec.js/wallet';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { ContractArtifact } from '@aztec/stdlib/abi';
import { type ContractInstanceWithAddress, getContractInstanceFromInstantiationParams } from '@aztec/stdlib/contract';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import { PublicKeys } from '@aztec/stdlib/keys';

import { expectL1Success } from '@oxide/deploy-lib/l1_tx.js';
import type { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { isOxideTokenLocked, publishOxideToken, registerOxideToken } from '@oxide/oxide-client/token.js';
import { TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { type OxideTokenImmutables, computeTokenImmutablesHash } from '@oxide/oxide-lib/token_immutables.js';

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export interface L2Inputs {
  deploymentEnv: string;
  version: string;
  chainId: string;
  registry: string;
  rollupVersion: string;
  portal: string;
  /** `null` until the enclave artifact fixes the `TeeRegistry`. */
  teeRegistry: string | null;
  name: string;
  symbol: string;
  decimals: number;
}

export interface L2InstanceRecord {
  address: string;
  version: number;
  salt: string;
  deployer: string;
  originalContractClassId: string;
  currentContractClassId: string;
  initializationHash: string;
  immutablesHash: string;
  publicKeys: string;
}

export interface L2Tuple {
  schema: 1;
  inputs: L2Inputs;
  /** `null` while {@link L2Inputs.teeRegistry} is `null`. */
  token: { external: boolean; instance: L2InstanceRecord } | null;
  broadcaster: { external: boolean; instance: L2InstanceRecord };
}

export type L2Node = Pick<AztecNode, 'getContract' | 'getPublicStorageAt'>;
export type L2Portal = Pick<OxidePortalContract, 'isInitialized' | 'getL2Portal' | 'initialize'>;

export function broadcasterSalt(inputs: Pick<L2Inputs, 'deploymentEnv'>): Fr {
  return Fr.fromBufferReduce(createHash('sha256').update(`oxide/l2/${inputs.deploymentEnv}/broadcaster`).digest());
}

export function tokenImmutables(inputs: L2Inputs): OxideTokenImmutables {
  if (inputs.teeRegistry === null) {
    throw new Error('The L2 token needs the TeeRegistry of the staged enclave.');
  }
  return {
    portal: EthAddress.fromString(inputs.portal),
    teeRegistry: EthAddress.fromString(inputs.teeRegistry),
    name: inputs.name,
    symbol: inputs.symbol,
    decimals: inputs.decimals,
    maxNoteAmount: TX_AMOUNT_CAP,
  };
}

export function recordInstance(i: ContractInstanceWithAddress): L2InstanceRecord {
  return {
    address: i.address.toString(),
    version: i.version,
    salt: i.salt.toString(),
    deployer: i.deployer.toString(),
    originalContractClassId: i.originalContractClassId.toString(),
    currentContractClassId: i.currentContractClassId.toString(),
    initializationHash: i.initializationHash.toString(),
    immutablesHash: i.immutablesHash.toString(),
    publicKeys: i.publicKeys.toString(),
  };
}

export interface ExternalL2Artifacts {
  token?: ContractArtifact;
  broadcaster?: ContractArtifact;
}

export async function predictL2Tuple(
  inputs: L2Inputs,
  external: { token?: ContractInstanceWithAddress; broadcaster?: ContractInstanceWithAddress } = {},
  artifacts: ExternalL2Artifacts = {},
): Promise<L2Tuple> {
  if (EthAddress.fromString(inputs.portal).isZero()) {
    throw new Error('An L2 token requires a nonzero L1 portal.');
  }
  if (Buffer.byteLength(inputs.name) > 31 || Buffer.byteLength(inputs.symbol) > 31) {
    throw new Error('The L2 token name and symbol must each fit in 31 bytes.');
  }
  const tokenInstantiation = async () => ({
    salt: Fr.ZERO,
    deployer: AztecAddress.ZERO,
    publicKeys: PublicKeys.default(),
    immutablesHash: await computeTokenImmutablesHash(tokenImmutables(inputs)),
  });
  for (const kind of ['token', 'broadcaster'] as const) {
    const live = external[kind];
    if (live) {
      const artifact =
        artifacts[kind] ?? (kind === 'token' ? OxideTokenContract.artifact : BroadcasterContract.artifact);
      // An imported broadcaster may have any instantiation inputs. A token's inputs follow from its immutables.
      const expected = await getContractInstanceFromInstantiationParams(
        artifact,
        kind === 'token'
          ? await tokenInstantiation()
          : {
              salt: live.salt,
              deployer: live.deployer,
              publicKeys: live.publicKeys,
              immutablesHash: live.immutablesHash,
            },
      );
      if (!isDeepStrictEqual(recordInstance(live), recordInstance(expected))) {
        throw new Error(
          `External L2 ${kind} differs from the artifact or its inputs. Supply its matching historical artifact to import it.`,
        );
      }
    }
  }
  const token =
    external.token ??
    (inputs.teeRegistry === null
      ? undefined
      : await getContractInstanceFromInstantiationParams(OxideTokenContract.artifact, await tokenInstantiation()));
  const broadcaster =
    external.broadcaster ??
    (await getContractInstanceFromInstantiationParams(BroadcasterContract.artifact, {
      salt: broadcasterSalt(inputs),
      deployer: AztecAddress.ZERO,
      publicKeys: PublicKeys.default(),
      immutablesHash: Fr.ZERO,
      constructorArgs: [],
    }));
  return {
    schema: 1,
    inputs,
    token: token ? { external: Boolean(external.token), instance: recordInstance(token) } : null,
    broadcaster: { external: Boolean(external.broadcaster), instance: recordInstance(broadcaster) },
  };
}

export interface L2TupleStatus {
  tokenPublished: boolean;
  tokenLocked: boolean;
  broadcasterPublished: boolean;
  portalInitialized: boolean;
}

export async function readL2Tuple(node: L2Node, portal: L2Portal, tuple: L2Tuple): Promise<L2TupleStatus> {
  const token = tuple.token && AztecAddress.fromStringUnsafe(tuple.token.instance.address);
  const broadcaster = AztecAddress.fromStringUnsafe(tuple.broadcaster.instance.address);
  const [tokenLive, broadcasterLive, initialized, l2Portal, locked] = await Promise.all([
    token && node.getContract(token),
    node.getContract(broadcaster),
    portal.isInitialized(),
    portal.getL2Portal(),
    token ? isOxideTokenLocked(node, token) : false,
  ]);
  for (const [name, live] of [
    ['token', tokenLive],
    ['broadcaster', broadcasterLive],
  ] as const) {
    const expected = tuple[name];
    if (!expected) {
      continue;
    }
    if (!live && expected.external) {
      throw new Error(`External L2 ${name} ${expected.instance.address} is not published on this rollup.`);
    }
    if (live && !isDeepStrictEqual(recordInstance(live), expected.instance)) {
      throw new Error(`L2 ${name} instance differs from the saved instantiation inputs.`);
    }
  }
  if (initialized ? !token || !l2Portal.equals(token) : !l2Portal.isZero()) {
    throw new Error(`The L1 portal binds a different L2 token: ${l2Portal.toString()}.`);
  }
  if (initialized && !tokenLive) {
    throw new Error('The L1 portal binds an L2 token that is not published.');
  }
  return {
    tokenPublished: Boolean(tokenLive),
    tokenLocked: Boolean(tokenLive) && locked,
    broadcasterPublished: Boolean(broadcasterLive),
    portalInitialized: initialized,
  };
}

export async function applyL2Tuple(
  node: L2Node,
  portal: L2Portal,
  tuple: L2Tuple,
  sender: { wallet: Wallet; address: AztecAddress },
  targets: readonly ('token' | 'portal' | 'broadcaster')[] = ['token', 'portal', 'broadcaster'],
): Promise<L2TupleStatus> {
  const generated = await predictL2Tuple(tuple.inputs);
  for (const name of ['token', 'broadcaster'] as const) {
    if (!tuple[name]?.external && !isDeepStrictEqual(generated[name], tuple[name])) {
      throw new Error(`The ${name} artifact or instantiation inputs changed after the plan was saved.`);
    }
  }
  const instantiation = (record: L2InstanceRecord) => ({
    salt: Fr.fromHexString(record.salt),
    ...(AztecAddress.fromStringUnsafe(record.deployer).isZero()
      ? { universalDeploy: true }
      : { deployer: AztecAddress.fromStringUnsafe(record.deployer) }),
    publicKeys: PublicKeys.fromString(record.publicKeys),
    immutablesHash: Fr.fromHexString(record.immutablesHash),
  });
  let status = await readL2Tuple(node, portal, tuple);
  if (targets.includes('token') && !status.tokenLocked) {
    const immutables = tokenImmutables(tuple.inputs);
    if (status.tokenPublished) {
      // Anyone can publish the token, so it can be published without the lock.
      const token = await registerOxideToken(
        sender.wallet,
        immutables,
        AztecAddress.fromStringUnsafe(tuple.token!.instance.address),
      );
      await token.methods.lock_update_delay().send({ from: sender.address });
    } else {
      await publishOxideToken(sender.wallet, immutables, sender.address);
    }
    status = await readL2Tuple(node, portal, tuple);
    if (!status.tokenLocked) {
      throw new Error('The token transaction did not publish and lock the token.');
    }
  }
  if (targets.includes('portal') && !status.portalInitialized) {
    if (!status.tokenLocked) {
      throw new Error('The L1 portal binding requires the published and locked L2 token.');
    }
    await expectL1Success(
      'portal.initialize',
      portal.initialize(AztecAddress.fromStringUnsafe(tuple.token!.instance.address).toField(), {
        waitForReceipt: true,
      }),
    );
    status = await readL2Tuple(node, portal, tuple);
    if (!status.portalInitialized) {
      throw new Error('The L1 portal transaction did not complete initialization.');
    }
  }
  if (targets.includes('broadcaster') && !status.broadcasterPublished) {
    const deploy = BroadcasterContract.deploy(sender.wallet, instantiation(tuple.broadcaster.instance));
    if (
      !(await deploy.getInstance()).address.equals(AztecAddress.fromStringUnsafe(tuple.broadcaster.instance.address))
    ) {
      throw new Error('The broadcaster deploy method differs from the planned address.');
    }
    await deploy.send({ from: sender.address });
    status = await readL2Tuple(node, portal, tuple);
    if (!status.broadcasterPublished) {
      throw new Error('The broadcaster transaction did not publish the instance.');
    }
  }
  return status;
}
