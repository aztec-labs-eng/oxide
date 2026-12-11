import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { ethAddressFromUserData } from '@oxide/oxide-lib/attestation/user_data.js';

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

import {
  type L1Registration,
  L1RegistrationNonceConsumed,
  type RegistryBinding,
  type RegistryPort,
} from './registrar.js';
import { TeeRegistryAbi } from './tee_registry_abi.js';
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
  'event TEEAdded(bytes32 indexed teeId, (uint8 role, uint8 algorithm, bytes key)[] keys, bytes32 messageKey, uint256 index)',
);
const ZERO32 = `0x${'00'.repeat(32)}`;
/** The roles `TeeRegistry` stores one key for, in order. Mirrors `ENCLAVE_KEY_ROLE_*`. */
const ENCLAVE_KEY_ROLES = [1, 2, 3] as const;

/** `TeeRegistry`'s TEE ID for an enclave address: the address left-padded to 32 bytes. */
function teeIdOf(teeAddress: string): Hex {
  return `0x${teeAddress.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
}

/** The TeeRegistry a fleet registers its enclaves on, from the fleet's bridge factory. */
export interface TeeRegistryConfig {
  address: Address;
  /** The block that deployed the registry: no TEEAdded event is older. */
  deploymentBlock: bigint;
  /** keccak256 of the registry's runtime code, from its deployment proof. */
  codeHash: Hex;
  l1ChainId: number;
  /** The L2 that receives the registration messages. */
  rollupVersion: string;
}

function hex(bytes: Buffer): Hex {
  return `0x${bytes.toString('hex')}`;
}

/** Registers enclaves on a TeeRegistry. Registration is permissionless: any funded L1 key can stage and register. */
export class TeeRegistryAdapter implements RegistryPort {
  private readonly public: ReturnType<typeof createPublicClient>;
  private readonly account: ReturnType<typeof privateKeyToAccount>;
  private readonly wallet: ReturnType<typeof createWalletClient>;

  private readonly address: Address;

  constructor(
    rpcUrl: string,
    privateKey: Hex,
    private readonly registry: TeeRegistryConfig,
    // Runs before every broadcast; the fleet passes its L1 sender lease check.
    private readonly beforeSend: () => Promise<void> = async () => {},
  ) {
    this.address = registry.address;
    this.public = createPublicClient({ transport: http(rpcUrl) });
    this.account = privateKeyToAccount(privateKey);
    this.wallet = createWalletClient({ account: this.account, transport: http(rpcUrl) });
  }

  private async read(functionName: string, args: readonly unknown[] = []): Promise<unknown> {
    return this.public.readContract({ address: this.address, abi: TeeRegistryAbi, functionName, args } as never);
  }

  private async send(
    functionName: string,
    args: readonly unknown[],
    onSubmitted?: (hash: Hex) => Promise<void>,
  ): Promise<{ hash: Hex; logs: readonly { address: Address; topics: readonly Hex[]; data: Hex }[] }> {
    await this.beforeSend();
    const hash = await this.wallet.writeContract({
      address: this.address,
      abi: TeeRegistryAbi,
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

  /** Fails unless the registry is on the configured chain and L2, and accepts exactly the attested PCR0. */
  async assertTopology(pcr0Hash: string): Promise<void> {
    const [chainId, code, registryPcr0Hash, rollupVersion, certManager] = await Promise.all([
      this.public.getChainId(),
      this.public.getCode({ address: this.address }),
      this.read('PCR0_HASH'),
      this.read('ROLLUP_VERSION'),
      this.read('TEE_CERT_MANAGER'),
    ]);
    if (
      chainId !== this.registry.l1ChainId ||
      !code ||
      code === '0x' ||
      keccak256(code).toLowerCase() !== this.registry.codeHash.toLowerCase() ||
      String(rollupVersion) !== this.registry.rollupVersion
    ) {
      throw new Error('deployed TeeRegistry topology differs from the reviewed fleet');
    }
    if (String(registryPcr0Hash).toLowerCase() !== pcr0Hash.toLowerCase()) {
      throw new Error('attested PCR0 is not the PCR0 the TeeRegistry accepts');
    }
    const onChainRoot = await this.public.readContract({
      address: certManager as Address,
      abi: CertManagerAbi,
      functionName: 'ROOT_CA_CERT_HASH',
    });
    if (onChainRoot.toLowerCase() !== NITRO_ROOT_CERT_KECCAK) {
      throw new Error('TeeRegistry CertManager pins a different Nitro root');
    }
  }

  /** The keys the registry holds for this enclave address. The registry accepts one PCR0, so it needs no PCR0. */
  async getBinding(teeAddress: string): Promise<RegistryBinding | undefined> {
    const keys = await Promise.all(
      ENCLAVE_KEY_ROLES.map(async role => {
        const [algorithm, key] = (await this.read('teeKey', [teeIdOf(teeAddress), role])) as readonly [number, Hex];
        return { role, algorithm, key: Buffer.from(key.slice(2), 'hex') };
      }),
    );
    if (keys[0].algorithm === 0) return undefined;
    return { keys: { keys } };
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
    const teeAddress = ethAddressFromUserData(u).toString();
    const data = encodeFunctionData({
      abi: TeeRegistryAbi,
      functionName: 'registerTee',
      args: [
        hex(attestationTbs),
        hex(signature),
        u.keys.map(({ role, algorithm, key }) => ({ role, algorithm, key: hex(key) })),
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
          abi: TeeRegistryAbi,
          eventName: 'TEEAdded',
          topics: log.topics as [Hex, ...Hex[]],
          data: log.data,
        });
        const args = decoded.args as { teeId: Hex; messageKey: Hex; index: bigint };
        if (args.teeId.toLowerCase() === teeIdOf(teeAddress)) {
          return { messageKey: args.messageKey, leafIndex: args.index.toString() };
        }
      } catch {
        /* another TeeRegistry event */
      }
    }
    return undefined;
  }

  /** The registration message the registry recorded, and the transaction that sent it. */
  async recoverRegistration(teeAddress: string): Promise<L1Registration> {
    const [messageKey, index] = (await this.read('$registrationMessages', [teeIdOf(teeAddress)])) as readonly [
      Hex,
      bigint,
    ];
    if (messageKey.toLowerCase() === ZERO32)
      throw new Error(`TeeRegistry has no registration message for ${teeAddress}`);
    const head = await this.public.getBlockNumber();
    for (let lo = this.registry.deploymentBlock; lo <= head; lo += 2000n) {
      const hi = lo + 1999n < head ? lo + 1999n : head;
      const logs = await this.public.getLogs({
        address: this.address,
        event: TeeAddedEvent,
        args: { teeId: teeIdOf(teeAddress) },
        fromBlock: lo,
        toBlock: hi,
      });
      const log = logs.find(item => item.args.messageKey?.toLowerCase() === messageKey.toLowerCase());
      if (log) {
        return { messageKey, leafIndex: index.toString(), transactionHash: log.transactionHash! };
      }
    }
    throw new Error(`L1 binding for ${teeAddress} exists, but TEEAdded was not found`);
  }
}
