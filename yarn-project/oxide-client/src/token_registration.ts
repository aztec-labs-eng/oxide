import { NO_FROM } from '@aztec-labs/aztec.js/account';
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall, Contract } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import type { ContractArtifact } from '@aztec-labs/stdlib/abi';
import {
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import {
  type OxideTokenImmutables,
  computeTokenImmutablesHash,
  tokenImmutablesAbiArg,
} from '@oxide/oxide-lib/token_immutables.js';

import { erc20Abi } from 'viem';

/** The instance of the token `artifact` that `immutables` commit to. */
export async function predictOxideTokenInstanceOf(
  artifact: ContractArtifact,
  immutables: OxideTokenImmutables,
): Promise<ContractInstanceWithAddress> {
  return await getContractInstanceFromInstantiationParams(artifact, {
    salt: Fr.ZERO,
    immutablesHash: await computeTokenImmutablesHash(immutables),
  });
}

/**
 * Registers the token at `address` with the wallet and stores its immutables. Every wallet that calls the token needs
 * them. Pass the `OxideToken` artifact of the caller's bindings.
 *
 * Throws if the immutables do not give `address`.
 */
export async function registerOxideTokenOf(
  wallet: Wallet,
  artifact: ContractArtifact,
  immutables: OxideTokenImmutables,
  address: AztecAddress,
): Promise<Contract> {
  const instance = await predictOxideTokenInstanceOf(artifact, immutables);
  if (!instance.address.equals(address)) {
    throw new Error(`Token immutables give ${instance.address.toString()}, not the token ${address.toString()}`);
  }
  await wallet.registerContract(instance, artifact);
  const token = Contract.at(instance.address, artifact, wallet);
  await token.methods.store_immutables(tokenImmutablesAbiArg(immutables)).simulate({ from: NO_FROM });
  return token;
}

/**
 * Publishes the token, locks its class-update delay, and stores its immutables, like {@link registerOxideTokenOf}.
 * Pass the `OxideToken` artifact of the caller's bindings.
 */
export async function publishOxideTokenOf(
  wallet: Wallet,
  artifact: ContractArtifact,
  immutables: OxideTokenImmutables,
  from: AztecAddress,
): Promise<Contract> {
  const publish = Contract.deploy(wallet, artifact, [], undefined, {
    salt: Fr.ZERO,
    immutablesHash: await computeTokenImmutablesHash(immutables),
    universalDeploy: true,
  });
  const token = await publish.register();
  await new BatchCall(wallet, [publish, token.methods.lock_update_delay()]).send({ from });
  await token.methods.store_immutables(tokenImmutablesAbiArg(immutables)).simulate({ from: NO_FROM });
  return token;
}

/** Reads the immutables of the token that `portal` binds: the portal's own values and its underlying's metadata. */
export async function readOxideTokenImmutables(portal: OxidePortalContract): Promise<OxideTokenImmutables> {
  const [teeRegistry, underlying, maxNoteAmount] = await Promise.all([
    portal.getTeeRegistry(),
    portal.getUnderlying(),
    portal.getTxAmountCap(),
  ]);
  const erc20 = { address: underlying.toString(), abi: erc20Abi } as const;
  const [name, symbol, decimals] = await Promise.all([
    portal.client.readContract({ ...erc20, functionName: 'name' }),
    portal.client.readContract({ ...erc20, functionName: 'symbol' }),
    portal.client.readContract({ ...erc20, functionName: 'decimals' }),
  ]);
  return { portal: portal.address, teeRegistry, name, symbol, decimals, maxNoteAmount };
}
