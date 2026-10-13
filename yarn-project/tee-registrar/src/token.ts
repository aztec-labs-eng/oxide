import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Contract, NO_WAIT } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { createAztecNodeClient, waitForTx } from '@aztec/aztec.js/node';
import { TxHash, TxStatus } from '@aztec/aztec.js/tx';
import { ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { type JsonRpcFetch, makeFetch } from '@aztec/foundation/json-rpc/client';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { deriveMasterMessageSigningSecretKey } from '@aztec/stdlib/keys';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import type { UserData } from '@oxide/oxide-lib/attestation/user_data.js';
import { computeSignerApprovalStorageSlot } from '@oxide/oxide-lib/hash.js';
import { splitSecpCoord } from '@oxide/oxide-lib/types.js';

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { TokenPort } from './registrar.js';
import type { HostRelease } from './verification.js';

function aztecNode(url: string) {
  const apiKey = process.env.AZTEC_NODE_API_KEY?.trim();
  if (!apiKey) return createAztecNodeClient(url);
  const base = makeFetch([1, 2, 3], false);
  const authenticated: JsonRpcFetch = (host, body, headers, noRetry) =>
    base(host, body, { ...headers, 'x-api-key': apiKey }, noRetry);
  return createAztecNodeClient(url, {}, authenticated);
}

export class TokenAdapter implements TokenPort {
  private readonly node;
  private readonly address;
  private readonly token;
  private readonly artifact;

  private constructor(
    node: ReturnType<typeof createAztecNodeClient>,
    tokenAddress: string,
    private readonly wallet: EmbeddedWallet,
    private readonly operatorAddress: AztecAddress,
    artifactPath: string,
    expectedArtifactSha256: string,
  ) {
    this.node = node;
    this.address = AztecAddress.fromStringUnsafe(tokenAddress);
    const artifactBytes = readFileSync(artifactPath);
    if (createHash('sha256').update(artifactBytes).digest('hex') !== expectedArtifactSha256) {
      throw new Error('L2 token artifact differs from reviewed SHA256');
    }
    const compiled = JSON.parse(artifactBytes.toString('utf8')) as NoirCompiledContract;
    const artifact = loadContractArtifact(compiled);
    if (artifact.name !== 'OxideToken') throw new Error('L2 artifact is not OxideToken');
    this.artifact = artifact;
    this.token = Contract.at(this.address, artifact, wallet);
  }

  static async create(input: {
    nodeUrl: string;
    tokenAddress: string;
    artifactPath: string;
    artifactSha256: string;
    operatorSecret: string;
    operatorSalt: string;
  }): Promise<TokenAdapter> {
    const node = aztecNode(input.nodeUrl);
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: true } });
    try {
      const secret = Fr.fromString(input.operatorSecret);
      const account = await wallet.createSchnorrInitializerlessAccount(
        secret,
        Fr.fromString(input.operatorSalt),
        deriveMasterMessageSigningSecretKey(secret),
      );
      const adapter = new TokenAdapter(
        node,
        input.tokenAddress,
        wallet,
        account.address,
        input.artifactPath,
        input.artifactSha256,
      );
      const deployed = await adapter.node.getContract(adapter.address);
      const contractClass = await getContractClassFromArtifact(adapter.artifact);
      if (
        !deployed ||
        !deployed.currentContractClassId.equals(contractClass.id) ||
        !deployed.originalContractClassId.equals(contractClass.id)
      ) {
        throw new Error('deployed L2 token class differs from the supplied artifact');
      }
      await wallet.registerContract(deployed, adapter.artifact);
      return adapter;
    } catch (error) {
      await wallet.stop();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.wallet.stop();
  }

  async assertTopology(hostRelease: HostRelease): Promise<void> {
    if (this.address.toString().toLowerCase() !== hostRelease.bridgeContext.L2_TOKEN_ADDRESS.toLowerCase()) {
      throw new Error('L2 token address differs from reviewed release');
    }
    const metadata = await this.wallet.getContractMetadata(this.address);
    if (!metadata.isContractPublished || metadata.initializationStatus !== ContractInitializationStatus.INITIALIZED) {
      throw new Error('reviewed L2 token is not published and initialized');
    }
    const contractClass = await getContractClassFromArtifact(this.artifact);
    if (
      !metadata.instance ||
      metadata.isContractUpdated ||
      !metadata.instance.originalContractClassId.equals(contractClass.id)
    ) {
      throw new Error('deployed L2 token class differs from the supplied artifact');
    }
  }

  async isSignerCheckpointed(keys: UserData): Promise<boolean> {
    const slot = await computeSignerApprovalStorageSlot({ x: keys.publicKeyX, y: keys.publicKeyY });
    const value = await this.node.getPublicStorageAt('checkpointed', this.address, slot);
    return value.equals(new Fr(1));
  }

  async waitForMessage(messageKey: string): Promise<void> {
    await waitForL1ToL2MessageReady(this.node, Fr.fromHexString(messageKey), { timeoutSeconds: 10 * 60 });
  }

  async consumeSigner(
    keys: UserData,
    leafIndex: string,
    onSubmitted: (hash: string) => Promise<void>,
  ): Promise<string> {
    const x = splitSecpCoord(keys.publicKeyX);
    const y = splitSecpCoord(keys.publicKeyY);
    const { txHash } = await this.token.methods
      .consume_signer_registration(x.hi, x.lo, y.hi, y.lo, new Fr(BigInt(leafIndex)))
      .send({ from: this.operatorAddress, wait: NO_WAIT });
    await onSubmitted(txHash.toString());
    await this.waitForSubmittedConsume(txHash.toString());
    return txHash.toString();
  }

  async waitForSubmittedConsume(hash: string): Promise<void> {
    const receipt = await waitForTx(this.node, TxHash.fromString(hash), {
      waitForStatus: TxStatus.CHECKPOINTED,
      timeout: 10 * 60,
    });
    if (receipt.status !== TxStatus.CHECKPOINTED) throw new Error('L2 consume was not checkpointed');
  }
}
