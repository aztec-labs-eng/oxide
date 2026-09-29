import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { ContractArtifact } from '@aztec-labs/stdlib/abi';
import {
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { expectL1Success } from '@oxide/deploy-lib/l1_tx.js';
import type { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export interface L2Inputs {
  deploymentEnv: string;
  version: string;
  chainId: string;
  registry: string;
  rollupVersion: string;
  portal: string;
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
  token: { external: boolean; instance: L2InstanceRecord };
  broadcaster: { external: boolean; instance: L2InstanceRecord };
}

export type L2Node = Pick<AztecNode, 'getContract' | 'getPublicStorageAt'>;
export type L2Portal = Pick<OxidePortalContract, 'isInitialized' | 'getL2Portal' | 'initialize'>;

export function l2Salt(inputs: Pick<L2Inputs, 'deploymentEnv' | 'version'>, node: 'token' | 'broadcaster'): Fr {
  const scope = node === 'token' ? `${inputs.deploymentEnv}/${inputs.version}` : inputs.deploymentEnv;
  return Fr.fromBufferReduce(createHash('sha256').update(`oxide/l2/${scope}/${node}`).digest());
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
  if (!Number.isInteger(inputs.decimals) || inputs.decimals < 0 || inputs.decimals > 255) {
    throw new Error('The L2 token decimals must fit in a u8.');
  }
  const instantiation = (node: 'token' | 'broadcaster') => ({
    salt: l2Salt(inputs, node),
    deployer: AztecAddress.ZERO,
    publicKeys: PublicKeys.default(),
    immutablesHash: Fr.ZERO,
  });
  const constructorArgs = [EthAddress.fromString(inputs.portal), inputs.name, inputs.symbol, inputs.decimals];
  for (const kind of ['token', 'broadcaster'] as const) {
    const live = external[kind];
    if (live) {
      const artifact =
        artifacts[kind] ?? (kind === 'token' ? OxideTokenContract.artifact : BroadcasterContract.artifact);
      if (
        kind === 'token' &&
        !artifact.storageLayout.portal_address?.slot.equals(OxideTokenContract.storage.portal_address.slot)
      ) {
        throw new Error('The historical token artifact has an unsupported portal storage layout.');
      }
      const expected = await getContractInstanceFromInstantiationParams(artifact, {
        salt: live.salt,
        deployer: live.deployer,
        publicKeys: live.publicKeys,
        immutablesHash: live.immutablesHash,
        constructorArgs: kind === 'token' ? constructorArgs : [],
      });
      if (!isDeepStrictEqual(recordInstance(live), recordInstance(expected))) {
        throw new Error(
          `External L2 ${kind} differs from the artifact or constructor inputs. Supply its matching historical artifact to import it.`,
        );
      }
    }
  }
  const token =
    external.token ??
    (await getContractInstanceFromInstantiationParams(OxideTokenContract.artifact, {
      ...instantiation('token'),
      constructorArgs,
    }));
  const broadcaster =
    external.broadcaster ??
    (await getContractInstanceFromInstantiationParams(BroadcasterContract.artifact, {
      ...instantiation('broadcaster'),
      constructorArgs: [],
    }));
  return {
    schema: 1,
    inputs,
    token: { external: Boolean(external.token), instance: recordInstance(token) },
    broadcaster: { external: Boolean(external.broadcaster), instance: recordInstance(broadcaster) },
  };
}

export interface L2TupleStatus {
  tokenPublished: boolean;
  tokenInitialized: boolean;
  broadcasterPublished: boolean;
  portalInitialized: boolean;
}

export async function readL2Tuple(node: L2Node, portal: L2Portal, tuple: L2Tuple): Promise<L2TupleStatus> {
  const token = AztecAddress.fromStringUnsafe(tuple.token.instance.address);
  const broadcaster = AztecAddress.fromStringUnsafe(tuple.broadcaster.instance.address);
  const [tokenLive, broadcasterLive, initialized, l2Portal, portalValue, portalHash] = await Promise.all([
    node.getContract(token),
    node.getContract(broadcaster),
    portal.isInitialized(),
    portal.getL2Portal(),
    node.getPublicStorageAt('latest', token, OxideTokenContract.storage.portal_address.slot),
    node.getPublicStorageAt('latest', token, OxideTokenContract.storage.portal_address.slot.add(new Fr(1))),
  ]);
  for (const [name, live] of [
    ['token', tokenLive],
    ['broadcaster', broadcasterLive],
  ] as const) {
    const expected = tuple[name];
    if (!live && expected.external) {
      throw new Error(`External L2 ${name} ${expected.instance.address} is not published on this rollup.`);
    }
    if (live && !isDeepStrictEqual(recordInstance(live), expected.instance)) {
      throw new Error(`L2 ${name} instance differs from the saved instantiation inputs.`);
    }
  }
  if (initialized ? !l2Portal.equals(token) : !l2Portal.isZero()) {
    throw new Error(`The L1 portal binds a different L2 token: ${l2Portal.toString()}.`);
  }
  const tokenInitialized = !portalValue.isZero();
  if (tokenInitialized) {
    const expectedPortal = EthAddress.fromString(tuple.inputs.portal).toField();
    if (!portalValue.equals(expectedPortal) || !portalHash.equals(await poseidon2Hash([expectedPortal]))) {
      throw new Error('The L2 token portal storage differs from the planned L1 portal.');
    }
    if (!tokenLive) {
      throw new Error('The L2 token is initialized but its instance is not published.');
    }
  } else if (!portalHash.isZero() || tuple.token.external || initialized) {
    throw new Error('The recorded L2 token has no completed portal initialization.');
  }
  return {
    tokenPublished: Boolean(tokenLive),
    tokenInitialized,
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
    if (!tuple[name].external && !isDeepStrictEqual(generated[name], tuple[name])) {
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
  if (targets.includes('token') && !status.tokenInitialized) {
    const i = tuple.inputs;
    const deploy = OxideTokenContract.deploy(
      sender.wallet,
      EthAddress.fromString(i.portal),
      i.name,
      i.symbol,
      i.decimals,
      instantiation(tuple.token.instance),
    );
    if (!(await deploy.getInstance()).address.equals(AztecAddress.fromStringUnsafe(tuple.token.instance.address))) {
      throw new Error('The token deploy method differs from the planned address.');
    }
    await deploy.send({ from: sender.address, skipInstancePublication: status.tokenPublished });
    status = await readL2Tuple(node, portal, tuple);
    if (!status.tokenInitialized) {
      throw new Error('The token transaction did not complete initialization.');
    }
  }
  if (targets.includes('portal') && !status.portalInitialized) {
    if (!status.tokenInitialized) {
      throw new Error('The L1 portal binding requires the initialized L2 token.');
    }
    await expectL1Success(
      'portal.initialize',
      portal.initialize(AztecAddress.fromStringUnsafe(tuple.token.instance.address).toField(), {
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
