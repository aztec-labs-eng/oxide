import { getSchnorrAccountContractAddress } from '@aztec-labs/accounts/schnorr';
import { generateSchnorrAccounts } from '@aztec-labs/accounts/testing';
import { createAztecNodeService, getConfigEnvVars } from '@aztec-labs/aztec-node';
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { publishContractClass, publishInstance } from '@aztec-labs/aztec.js/deployment';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxStatus } from '@aztec-labs/aztec.js/tx';
import { getL1ContractsConfigEnvVars } from '@aztec-labs/ethereum/config';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec-labs/foundation/json-rpc/server';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { getVKTreeRoot } from '@aztec-labs/noir-protocol-circuits-types/vk-tree';
import { protocolContractsHash } from '@aztec-labs/protocol-contracts';
import { AuthRegistryArtifact, getStandardAuthRegistry } from '@aztec-labs/standard-contracts/auth-registry';
import {
  HandshakeRegistryArtifact,
  getStandardHandshakeRegistry,
} from '@aztec-labs/standard-contracts/handshake-registry';
import { PublicChecksArtifact, getStandardPublicChecks } from '@aztec-labs/standard-contracts/public-checks';
import { AztecNodeApiSchema } from '@aztec-labs/stdlib/interfaces/client';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';
import { getGenesisValues } from '@aztec-labs/world-state/testing';

import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { parseUnits } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { DATA, L1_RPC, type LocalRuntimeConfig, devKey } from './config.js';

export async function startNetwork(
  realProofs: boolean,
  runtime: LocalRuntimeConfig,
  bbBinaryPath: string | undefined,
  rpcBindHosts: readonly string[],
) {
  const noirExecuteBinaryPath = process.env.NOIR_EXECUTE_BINARY_PATH;
  if (!noirExecuteBinaryPath) {
    throw new Error('Start through deployer/local/oxide.sh to configure the native Noir witness solver');
  }
  const [deployer] = await generateSchnorrAccounts(1, 'schnorr');
  const secret = Fr.random();
  const salt = Fr.random();
  const signingKey = deriveSchnorrSigningKey(secret);
  const accountData = [
    deployer,
    {
      secret,
      salt,
      signingKey,
      type: 'schnorr' as const,
      address: await getSchnorrAccountContractAddress(signingKey, salt, secret),
    },
  ];
  const { genesisArchiveRoot, genesis, fundingNeeded } = await getGenesisValues(
    accountData.map(a => a.address),
    new Fr(parseUnits(runtime.funding.feeJuice, 18)),
  );
  const timing = {
    ...getL1ContractsConfigEnvVars(),
    ...runtime.timing,
  };
  const deployment = await deployAztecL1Contracts(L1_RPC, devKey(0), 1, {
    ...timing,
    vkTreeRoot: getVKTreeRoot(),
    protocolContractsHash,
    genesisArchiveRoot,
    feeJuicePortalInitialBalance: fundingNeeded,
    aztecTargetCommitteeSize: 0,
    slasherEnabled: false,
    realVerifier: realProofs,
  });
  const node = await createAztecNodeService(
    {
      ...getConfigEnvVars(),
      ...timing,
      ...deployment.l1ContractAddresses,
      l1RpcUrls: [L1_RPC],
      l1ChainId: 1,
      rollupVersion: deployment.rollupVersion,
      dataDirectory: path.join(DATA, 'node'),
      realProofs,
      bbBinaryPath: bbBinaryPath ?? execFileSync('which', ['aztec-bb'], { encoding: 'utf8' }).trim(),
      bbWorkingDirectory: path.join(DATA, 'bb'),
      noirExecuteBinaryPath,
      noirExecuteWorkingDirectory: path.join(DATA, 'noir-execute'),
      p2pEnabled: false,
      disableValidator: false,
      allowUnsafeInboxCatchupCapacity: true,
      allowEphemeralSigningProtection: true,
      sequencerPollingIntervalMS: 100,
      archiverPollingIntervalMS: 100,
      viemPollingIntervalMS: 100,
      worldStateBlockCheckIntervalMS: 100,
      blockDurationMs: 500,
      minBlockDuration: 0.1,
      attestationPropagationTime: 0.1,
      checkpointProposalPrepareTime: 0.1,
      sequencerPublisherPrivateKeys: [new SecretValue(devKey(1))],
      validatorPrivateKeys: new SecretValue([devKey(1)]),
      coinbase: EthAddress.fromString(privateKeyToAddress(devKey(1))),
      enableProverNode: true,
      proverPublisherPrivateKeys: [new SecretValue(devKey(2))],
      proverAgentCount: 1,
      proverBrokerMaxEpochsToKeepResultsFor: timing.aztecProofSubmissionEpochs + 1,
      useAutomineSequencer: false,
      automineEnableProveEpoch: false,
    },
    { dateProvider: new DateProvider() },
    { genesis },
  );
  const servers = await Promise.all(
    rpcBindHosts.map(host =>
      startHttpRpcServer(
        createNamespacedSafeJsonRpcServer({ aztec: [node, AztecNodeApiSchema] }, { maxBodySizeBytes: '50mb' }),
        { host, port: 8080 },
      ),
    ),
  );
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: realProofs } });
  wallet.setMinFeePadding(30);
  const accounts = [];
  for (const data of accountData) {
    const account = await wallet.createSchnorrAccount(data.secret, data.salt, data.signingKey);
    const method = await account.getDeployMethod();
    await method.send({ from: NO_FROM, wait: { waitForStatus: TxStatus.CHECKPOINTED } });
    accounts.push(account);
  }
  const standardContracts = [
    { artifact: AuthRegistryArtifact, definition: await getStandardAuthRegistry() },
    { artifact: HandshakeRegistryArtifact, definition: await getStandardHandshakeRegistry() },
    { artifact: PublicChecksArtifact, definition: await getStandardPublicChecks() },
  ];
  for (const { artifact, definition } of standardContracts) {
    const from = accounts[0].address;
    const wait = { waitForStatus: TxStatus.CHECKPOINTED };
    if (!(await wallet.getContractClassMetadata(definition.contractClass.id)).isContractClassPubliclyRegistered) {
      await (await publishContractClass(wallet, artifact)).send({ from, wait });
    }
    if (!(await wallet.getContractMetadata(definition.instance.address)).isContractPublished) {
      await publishInstance(wallet, definition.instance).send({ from, wait });
    }
  }
  return {
    node,
    wallet,
    accounts,
    accountData,
    deployment,
    stop: async () => {
      await wallet.stop();
      await Promise.all(
        servers.map(
          server => new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))),
        ),
      );
      await node.stop();
    },
  };
}

export type LocalNetwork = Awaited<ReturnType<typeof startNetwork>>;
