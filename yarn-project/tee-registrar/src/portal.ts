import { Buffer32 } from '@aztec/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';

import {
  type Address,
  type Hex,
  TransactionNotFoundError,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  type TransactionSerialized,
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  parseAbiItem,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { PortalAbi } from './portal_abi.js';
import { type L1Registration, L1RegistrationNonceConsumed, type PortalBinding, type PortalPort } from './registrar.js';
import type { HostRelease } from './verification.js';
import { NITRO_ROOT_CERT_KECCAK } from './verification.js';

const CertManagerAbi = parseAbi([
  'function verified(bytes32) view returns (bytes)',
  'function ROOT_CA_CERT_HASH() view returns (bytes32)',
]);
const NitroValidatorAbi = parseAbi([
  'function attestationSha384(bytes32) view returns (bytes)',
  'function verifiedAttestationLeaf(bytes32) view returns (bytes32)',
]);
const TeeAddedEvent = parseAbiItem(
  'event TEEAdded(address indexed tee, bytes32 pubKeyX, bytes32 pubKeyY, bytes32 encPubKeyX, bytes32 encPubKeyY, bytes32 messageKey, uint256 index)',
);
const ZERO32 = `0x${'00'.repeat(32)}`;

function hex(bytes: Buffer): Hex {
  return `0x${bytes.toString('hex')}`;
}

export class PortalAdapter implements PortalPort {
  private readonly public: ReturnType<typeof createPublicClient>;
  private readonly account: ReturnType<typeof privateKeyToAccount>;
  private readonly wallet: ReturnType<typeof createWalletClient>;

  constructor(
    private readonly rpcUrl: string,
    private readonly privateKey: Hex,
    private readonly address: Address,
    private readonly deploymentBlock: bigint,
    private readonly expectedCodeHash: Hex,
    // Runs before every broadcast; the fleet passes its L1 sender lease check.
    private readonly beforeSend: () => Promise<void> = async () => {},
  ) {
    this.public = createPublicClient({ transport: http(rpcUrl) });
    this.account = privateKeyToAccount(privateKey);
    this.wallet = createWalletClient({ account: this.account, transport: http(rpcUrl) });
  }

  private async read(functionName: string, args: readonly unknown[] = []): Promise<unknown> {
    return this.public.readContract({ address: this.address, abi: PortalAbi, functionName, args } as never);
  }

  private async send(
    functionName: string,
    args: readonly unknown[],
    onSubmitted?: (hash: Hex) => Promise<void>,
  ): Promise<{ hash: Hex; logs: readonly { address: Address; topics: readonly Hex[]; data: Hex }[] }> {
    await this.beforeSend();
    const hash = await this.wallet.writeContract({
      address: this.address,
      abi: PortalAbi,
      functionName,
      args,
    } as never);
    await onSubmitted?.(hash);
    // A later staging call may depend on this write, so wait for inclusion. One receipt is enough, as in
    // upstream: staging and registerTee share this signer, so nonce order keeps registerTee behind every
    // staging write on any fork.
    const receipt = await this.public.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 10 * 60 * 1000 });
    if (receipt.status !== 'success') throw new Error(`L1 ${functionName} reverted (${hash})`);
    return { hash, logs: receipt.logs };
  }

  async assertTopology(hostRelease: HostRelease): Promise<void> {
    if (hostRelease.bridgeContext.PORTAL_ADDRESS.toLowerCase() !== this.address.toLowerCase()) {
      throw new Error('Portal address differs from reviewed release');
    }
    const [chainId, initialized, l2Portal, rollupVersion, code, certManager] = await Promise.all([
      this.public.getChainId(),
      this.read('$initialized'),
      this.read('$l2Portal'),
      this.read('ROLLUP_VERSION'),
      this.public.getCode({ address: this.address }),
      this.read('TEE_CERT_MANAGER'),
    ]);
    if (
      chainId.toString() !== hostRelease.bridgeContext.L1_CHAIN_ID ||
      initialized !== true ||
      String(l2Portal).toLowerCase() !== hostRelease.bridgeContext.L2_TOKEN_ADDRESS.toLowerCase() ||
      String(rollupVersion) !== hostRelease.bridgeContext.ROLLUP_VERSION ||
      !code ||
      code === '0x' ||
      keccak256(code).toLowerCase() !== this.expectedCodeHash.toLowerCase()
    ) {
      throw new Error('deployed Portal topology differs from reviewed release');
    }
    const onChainRoot = await this.public.readContract({
      address: certManager as Address,
      abi: CertManagerAbi,
      functionName: 'ROOT_CA_CERT_HASH',
    });
    if (onChainRoot.toLowerCase() !== NITRO_ROOT_CERT_KECCAK) {
      throw new Error('Portal CertManager pins a different Nitro root');
    }
  }

  async isPcr0Approved(pcr0Hash: string): Promise<boolean> {
    return (await this.read('$approvedTeePcr0', [pcr0Hash])) === true;
  }

  async getBinding(teeAddress: string): Promise<PortalBinding | undefined> {
    const result = (await this.read('$teeBindings', [teeAddress])) as readonly [
      Hex,
      {
        pubKeyX: Hex;
        pubKeyY: Hex;
        encPubKeyX: Hex;
        encPubKeyY: Hex;
      },
    ];
    if (result[0].toLowerCase() === ZERO32) return undefined;
    return {
      pcr0Hash: result[0],
      keys: {
        publicKeyX: Buffer32.fromString(result[1].pubKeyX),
        publicKeyY: Buffer32.fromString(result[1].pubKeyY),
        encPubKeyX: Buffer32.fromString(result[1].encPubKeyX),
        encPubKeyY: Buffer32.fromString(result[1].encPubKeyY),
      },
    };
  }

  async stageAttestation(attestation: AttestationData): Promise<void> {
    const certManager = (await this.read('TEE_CERT_MANAGER')) as Address;
    const validator = (await this.read('TEE_NITRO_VALIDATOR')) as Address;
    const entries = getCertStagingEntries(attestation.attestation);
    for (const entry of entries.ca) {
      const cached = await this.public.readContract({
        address: certManager,
        abi: CertManagerAbi,
        functionName: 'verified',
        args: [entry.certHash.toString() as Hex],
      });
      if (cached === '0x') await this.send('verifyTeeCACert', [hex(entry.cert), entry.parentCertHash.toString()]);
    }
    const leafCached = await this.public.readContract({
      address: certManager,
      abi: CertManagerAbi,
      functionName: 'verified',
      args: [entries.leafCertHash.toString() as Hex],
    });
    if (leafCached === '0x')
      await this.send('verifyTeeClientCert', [hex(entries.client.cert), entries.client.parentCertHash.toString()]);

    const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestation.attestation);
    const key = attestationTbsKeccak.toString() as Hex;
    const sha384 = await this.public.readContract({
      address: validator,
      abi: NitroValidatorAbi,
      functionName: 'attestationSha384',
      args: [key],
    });
    if (sha384 === '0x') await this.send('verifyTeeAttestationHash', [hex(attestationTbs)]);
    const verifiedLeaf = await this.public.readContract({
      address: validator,
      abi: NitroValidatorAbi,
      functionName: 'verifiedAttestationLeaf',
      args: [key],
    });
    if (verifiedLeaf.toLowerCase() === ZERO32)
      await this.send('verifyTeeAttestationSig', [key, hex(signature), entries.leafCertHash.toString()]);
  }

  async registerTee(
    attestation: AttestationData,
    onPrepared: (hash: string, signedTransaction: string) => Promise<void>,
  ): Promise<L1Registration> {
    const { attestationTbs, signature } = decodeAttestationTbs(attestation.attestation);
    const u = attestation.userData;
    const teeAddress = ethAddressFromSecpPublicKey({ x: u.publicKeyX, y: u.publicKeyY }).toString();
    const data = encodeFunctionData({
      abi: PortalAbi,
      functionName: 'registerTee',
      args: [
        hex(attestationTbs),
        hex(signature),
        u.publicKeyX.toString(),
        u.publicKeyY.toString(),
        u.encPubKeyX.toString(),
        u.encPubKeyY.toString(),
      ],
    } as never);
    const request = await this.wallet.prepareTransactionRequest({
      account: this.account,
      chain: null,
      to: this.address,
      data,
    });
    const signed = await this.wallet.signTransaction({ ...request, chain: null });
    const hash = keccak256(signed);
    await this.beforeSend();
    await onPrepared(hash, signed); // Durable before the first broadcast.
    await this.beforeSend(); // Journaling can take long enough to lose the lease; keep this final check.
    await this.wallet.sendRawTransaction({ serializedTransaction: signed });
    return await this.waitForSubmittedRegistration(hash, teeAddress);
  }

  async waitForSubmittedRegistration(
    hash: string,
    teeAddress: string,
    signedTransaction?: string,
  ): Promise<L1Registration> {
    let reconcile: (() => Promise<L1Registration | undefined>) | undefined;
    if (signedTransaction) {
      const serializedTransaction = signedTransaction as TransactionSerialized;
      if (keccak256(serializedTransaction).toLowerCase() !== hash.toLowerCase()) {
        throw new Error('journaled L1 signed transaction hash mismatch');
      }
      const { nonce } = parseTransaction(serializedTransaction);
      if (nonce === undefined) throw new Error('journaled L1 signed transaction has no nonce');
      const sender = await recoverTransactionAddress({ serializedTransaction });
      reconcile = () => this.reconcileConsumedNonce(hash, teeAddress, sender, nonce);
      const recovered = await reconcile();
      if (recovered) return recovered;
      await this.beforeSend();
      try {
        await this.wallet.sendRawTransaction({ serializedTransaction });
      } catch (error) {
        const recovered = await reconcile();
        if (recovered) return recovered;
        // Only suppress a broadcast error when the RPC knows this exact transaction.
        try {
          await this.public.getTransaction({ hash: hash as Hex });
        } catch (lookupError) {
          if (lookupError instanceof TransactionNotFoundError) throw error;
          throw lookupError;
        }
      }
    }
    let receipt: TransactionReceipt;
    try {
      receipt = await this.public.waitForTransactionReceipt({ hash: hash as Hex, timeout: 180_000 });
    } catch (error) {
      // A different transaction may have consumed the nonce while we waited.
      const recovered = await reconcile?.();
      if (recovered) return recovered;
      throw error;
    }
    return this.registrationFromReceipt(hash, teeAddress, receipt);
  }

  private async reconcileConsumedNonce(
    hash: string,
    teeAddress: string,
    sender: Address,
    nonce: number,
  ): Promise<L1Registration | undefined> {
    // Pending or merely latest state cannot prove that an old signed transaction is dead after a reorg.
    const minedNonce = await this.public.getTransactionCount({ address: sender, blockTag: 'finalized' });
    if (minedNonce <= nonce) return undefined;
    let receipt: TransactionReceipt;
    try {
      receipt = await this.public.getTransactionReceipt({ hash: hash as Hex });
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) throw new L1RegistrationNonceConsumed(hash);
      throw error;
    }
    return this.registrationFromReceipt(hash, teeAddress, receipt);
  }

  private registrationFromReceipt(hash: string, teeAddress: string, receipt: TransactionReceipt): L1Registration {
    if (receipt.status !== 'success') throw new Error(`submitted L1 registration reverted (${hash})`);
    const event = this.decodeTeeAdded(receipt.logs, teeAddress);
    if (!event) throw new Error(`submitted L1 registration lacks TEEAdded for ${teeAddress}`);
    return { ...event, transactionHash: hash };
  }

  private decodeTeeAdded(
    logs: readonly { address: Address; topics: readonly Hex[]; data: Hex }[],
    teeAddress: string,
  ): Omit<L1Registration, 'transactionHash'> | undefined {
    for (const log of logs) {
      if (log.address.toLowerCase() !== this.address.toLowerCase()) continue;
      try {
        const decoded = decodeEventLog({
          abi: PortalAbi,
          eventName: 'TEEAdded',
          topics: log.topics as [Hex, ...Hex[]],
          data: log.data,
        });
        const args = decoded.args as { tee: Address; messageKey: Hex; index: bigint };
        if (args.tee.toLowerCase() === teeAddress.toLowerCase()) {
          return { messageKey: args.messageKey, leafIndex: args.index.toString() };
        }
      } catch {
        /* another Portal event */
      }
    }
    return undefined;
  }

  async recoverRegistration(teeAddress: string): Promise<L1Registration> {
    const head = await this.public.getBlockNumber();
    for (let lo = this.deploymentBlock; lo <= head; lo += 2000n) {
      const hi = lo + 1999n < head ? lo + 1999n : head;
      const logs = await this.public.getLogs({
        address: this.address,
        event: TeeAddedEvent,
        args: { tee: teeAddress as Address },
        fromBlock: lo,
        toBlock: hi,
      });
      if (logs.length > 0) {
        const log = logs[0];
        return {
          messageKey: log.args.messageKey!,
          leafIndex: log.args.index!.toString(),
          transactionHash: log.transactionHash!,
        };
      }
    }
    throw new Error(`L1 binding for ${teeAddress} exists, but TEEAdded was not found`);
  }
}
