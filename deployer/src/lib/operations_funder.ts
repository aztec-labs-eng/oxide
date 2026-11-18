// The environment's operations funder: a key that holds Sepolia ETH and the L1 fee asset, and tops up the keys the
// pipeline creates for a unit (a fleet's registrar, a relayer, a resolver watcher) as soon as they exist, so no
// rollout waits for someone to fund them by hand. Top-ups are idempotent: a key at or above its minimum gets nothing.
// It is not the L1 deployer key, whose nonces Etherplan reserves while an apply runs.
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { L1FeeJuicePortalManager } from '@aztec-labs/aztec.js/ethereum';
import { FeeJuicePaymentMethodWithClaim } from '@aztec-labs/aztec.js/fee';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import { type AccountManager, ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import { sha512ToGrumpkinScalar } from '@aztec-labs/foundation/crypto/sha512';
import { createLogger } from '@aztec-labs/foundation/log';
import { deriveMasterMessageSigningSecretKey } from '@aztec-labs/stdlib/keys';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Hex, createPublicClient, createWalletClient, formatEther, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { saveReceiptWaits } from '../etherplan/receipt_waits.js';
import { withSignerLease } from '../etherplan/with_key_lease.js';
import { deploymentAztecNode } from './aztec_node.js';
import { bytes32, parseJson, record, requireValue, run, stringField } from './commands.js';
import { deployEnvironment } from './environment.js';
import { waitForReceipt } from './l1_receipt.js';
import { catalogPath } from './s3_catalog_store.js';

function recordFundingWaits(waits: number, started: number): void {
  const environment = process.env.TARGET_ENVIRONMENT;
  const id = process.env.UNIT_ID ?? process.env.TEE_FLEET_ID;
  if (!environment || !id) return;
  const project = id.startsWith('flt-') ? 'fleet-funding' : id.startsWith('rop-') ? 'resolver-foundation' : undefined;
  if (!project) return;
  saveReceiptWaits(project, `${environment}__${id}`, 'script', waits, Date.now() - started);
}

const decimal = /^(0|[1-9][0-9]*)$/;

/** How much to send so a balance below `minimum` reaches `target`; zero when it is at or above the minimum. */
export function topUpAmount(balance: bigint, minimum: bigint, target: bigint): bigint {
  requireValue(minimum <= target, 'the top-up minimum is above its target');
  return balance >= minimum ? 0n : target - balance;
}

function funderKey(): Hex {
  return stringField(process.env.OPERATIONS_FUNDER_PRIVATE_KEY, 'OPERATIONS_FUNDER_PRIVATE_KEY', bytes32) as Hex;
}

function l1Rpc(): string {
  return stringField(process.env.ETH_RPC_URL || process.env.L1_RPC_URL, 'ETH_RPC_URL or L1_RPC_URL');
}

function secretValue(secretId: string): string {
  const response = record(
    parseJson(
      run('aws', ['secretsmanager', 'get-secret-value', '--secret-id', secretId, '--output', 'json', '--no-cli-pager'])
        .stdout,
      'secret',
    ),
    'secret',
  );
  return stringField(response.SecretString, `${secretId} value`);
}

// fund_l1_key SECRET_ID MINIMUM_WEI TARGET_WEI: tops up the Ethereum key in SECRET_ID to TARGET_WEI when it holds
// less than MINIMUM_WEI.
export async function fundL1Key(args: string[]): Promise<void> {
  const [secretId, minimumText, targetText, ...extra] = args;
  requireValue(
    secretId && minimumText && targetText && extra.length === 0,
    'usage: fund_l1_key SECRET_ID MINIMUM_WEI TARGET_WEI',
  );
  const minimum = BigInt(stringField(minimumText, 'minimum', decimal));
  const target = BigInt(stringField(targetText, 'target', decimal));
  const key = stringField(secretValue(secretId).trim(), `${secretId} key`, bytes32) as Hex;
  const recipient = privateKeyToAccount(key).address;
  const transport = http(l1Rpc());
  const client = createPublicClient({ transport });
  const chainId = await client.getChainId();
  requireValue(chainId === deployEnvironment().chain.chainId, 'L1 RPC serves another chain than the environment');
  const balance = await client.getBalance({ address: recipient });
  const amount = topUpAmount(balance, minimum, target);
  if (amount === 0n) {
    console.log(JSON.stringify({ recipient, balance: formatEther(balance), funded: '0' }));
    return;
  }
  const funder = privateKeyToAccount(funderKey());
  await withSignerLease(
    'operations-funder',
    `${process.env.TARGET_ENVIRONMENT}__operations-funder`,
    funder.address,
    async lease => {
      const balance = await client.getBalance({ address: recipient });
      const amount = topUpAmount(balance, minimum, target);
      if (amount === 0n) {
        console.log(JSON.stringify({ recipient, balance: formatEther(balance), funded: '0' }));
        return;
      }
      const available = await client.getBalance({ address: funder.address });
      requireValue(
        available > amount,
        `operations funder ${funder.address} holds ${formatEther(available)} ETH, ` +
          `not the ${formatEther(amount)} ETH ${recipient} needs`,
      );
      const chain = {
        id: chainId,
        name: `chain-${chainId}`,
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: [l1Rpc()] } },
      };
      const started = Date.now();
      const guarded = {
        ...funder,
        async signTransaction(request: Parameters<typeof funder.signTransaction>[0]) {
          await lease.assertHeld();
          return funder.signTransaction(request);
        },
      };
      const hash = await createWalletClient({ account: guarded, chain, transport }).sendTransaction({
        to: recipient,
        value: amount,
        chain,
        account: guarded,
      });
      const receipt = await waitForReceipt(client, hash);
      requireValue(receipt.status === 'success', `top-up ${hash} to ${recipient} failed`);
      recordFundingWaits(1, started);
      console.log(JSON.stringify({ recipient, balance: formatEther(balance), funded: formatEther(amount), tx: hash }));
    },
  );
}

type PendingClaim = { claimAmount: string; claimSecret: string; messageHash: string; messageLeafIndex: string };

// A bridged claim is the only way to spend the bridged fee asset, so it is kept in the releases bucket from the L1
// bridge until the L2 claim lands; a crashed run resumes it instead of bridging again.
function claimStore(bucket: string, environment: string, recipient: string) {
  const key = catalogPath(environment, `operations/fee-juice-claims/${recipient.toLowerCase()}.json`);
  const temporary = () => mkdtempSync(path.join(os.tmpdir(), 'oxide-fee-juice-claim-'));
  return {
    get(): PendingClaim | undefined {
      const directory = temporary();
      try {
        const file = path.join(directory, 'claim.json');
        const result = run('aws', ['s3', 'cp', `s3://${bucket}/${key}`, file, '--no-progress'], { allowFailure: true });
        if (result.status !== 0) {
          requireValue(
            /404|NoSuchKey|Not Found|does not exist/.test(result.stderr),
            `cannot read claim: ${result.stderr}`,
          );
          return undefined;
        }
        return record(parseJson(readFileSync(file), 'pending claim'), 'pending claim') as PendingClaim;
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    set(claim: PendingClaim): void {
      const directory = temporary();
      try {
        const file = path.join(directory, 'claim.json');
        writeFileSync(file, JSON.stringify(claim), { mode: 0o600 });
        run('aws', ['s3', 'cp', file, `s3://${bucket}/${key}`, '--no-progress']);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    clear(): void {
      run('aws', ['s3', 'rm', `s3://${bucket}/${key}`]);
    },
  };
}

const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);

const l2AccountKinds = ['initializerless', 'schnorr', 'l2-deployer'] as const;
type L2AccountKind = (typeof l2AccountKinds)[number];

/**
 * The keys of an L2 account from its secret value. An `initializerless` or `schnorr` account stores `{secret, salt}`.
 * The `l2-deployer` stores only its secret: it is an initializerless account with salt zero, as `seed_aws_params`
 * creates it.
 */
export function l2AccountKeys(kind: L2AccountKind, value: string): { secret: Fr; salt: Fr; initializerless: boolean } {
  if (kind === 'l2-deployer') {
    return {
      secret: Fr.fromString(stringField(value.trim(), 'L2 deployer secret', bytes32)),
      salt: Fr.ZERO,
      initializerless: true,
    };
  }
  const keys = record(parseJson(value, 'L2 account secret'), 'L2 account secret');
  return {
    secret: Fr.fromString(stringField(keys.secret, 'L2 account secret', bytes32)),
    salt: Fr.fromString(stringField(keys.salt, 'L2 account salt', bytes32)),
    initializerless: kind === 'initializerless',
  };
}

// fund_l2_account SECRET_ID {initializerless|schnorr|l2-deployer} MINIMUM AMOUNT [--check]: bridges AMOUNT of the fee
// asset to the Aztec account in SECRET_ID when it holds less than MINIMUM Fee Juice or, for a Schnorr account, is not
// deployed yet, then claims it on L2; the claim deploys a Schnorr account. A registrar operator is an initializerless
// account; a resolver watcher is a Schnorr account; the environment's L2 deployer is funded by hand with `l2-deployer`.
// With --check it sends nothing: it prints the account, the funder's balances and the action a run would take.
export async function fundL2Account(args: string[]): Promise<void> {
  const check = args.includes('--check');
  const [secretId, kind, minimumText, amountText, ...extra] = args.filter(arg => arg !== '--check');
  requireValue(
    secretId && l2AccountKinds.includes(kind as L2AccountKind) && minimumText && amountText && extra.length === 0,
    `usage: fund_l2_account SECRET_ID {${l2AccountKinds.join('|')}} MINIMUM AMOUNT [--check]`,
  );
  const minimum = BigInt(stringField(minimumText, 'minimum', decimal));
  const amount = BigInt(stringField(amountText, 'amount', decimal));
  requireValue(amount > minimum, 'the bridged amount must exceed the minimum');
  const environment = deployEnvironment();
  const bucket = stringField(process.env.RELEASE_BUCKET, 'RELEASE_BUCKET');
  const { secret, salt, initializerless } = l2AccountKeys(kind as L2AccountKind, secretValue(secretId));
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: true } });
  try {
    // The same derivations the registrar, the resolver watcher and the bridge deployments use for their accounts.
    const account: AccountManager = initializerless
      ? await wallet.createSchnorrInitializerlessAccount(secret, salt, deriveMasterMessageSigningSecretKey(secret))
      : await wallet.createSchnorrAccount(
          secret,
          salt,
          sha512ToGrumpkinScalar([secret, sha256(Buffer.from('schnorr_signing_key')).readUInt32BE(0)]),
        );
    const recipient = account.address;
    const deployed =
      !(await account.hasInitializer()) ||
      (await wallet.getContractMetadata(recipient)).initializationStatus === ContractInitializationStatus.INITIALIZED;
    const balance = await getFeeJuiceBalance(recipient, node);
    const funded = deployed && balance >= minimum;
    if (funded && !check) {
      console.log(JSON.stringify({ recipient: recipient.toString(), feeJuice: balance.toString(), funded: '0' }));
      return;
    }
    const claims = claimStore(bucket, environment.name, recipient.toString());
    let pending = funded ? undefined : claims.get();
    const l1 = createExtendedL1Client(
      [l1Rpc()],
      funderKey(),
      createEthereumChain([l1Rpc()], environment.chain.chainId).chainInfo,
    );
    const feeAsset = (await node.getNodeInfo()).l1ContractAddresses.feeJuiceAddress.toString() as Hex;
    const fundersFeeAsset = async () =>
      (await l1.readContract({
        address: feeAsset,
        abi: erc20,
        functionName: 'balanceOf',
        args: [l1.account.address],
      })) as bigint;
    if (check) {
      requireValue(
        (await l1.getChainId()) === environment.chain.chainId,
        'L1 RPC serves another chain than the environment',
      );
      const held = await fundersFeeAsset();
      const bridge =
        held >= amount ? `bridge ${amount}` : `bridge ${amount}, but the funder holds too little fee asset`;
      console.log(
        JSON.stringify({
          recipient: recipient.toString(),
          deployed,
          feeJuice: balance.toString(),
          funder: l1.account.address,
          funderEth: formatEther(await l1.getBalance({ address: l1.account.address })),
          funderFeeAsset: held.toString(),
          feeAsset,
          action: funded ? 'none' : pending ? `claim pending ${pending.claimAmount}` : bridge,
        }),
      );
      return;
    }
    let settledElsewhere = false;
    if (!pending)
      await withSignerLease(
        'operations-funder',
        `${environment.name}__operations-funder`,
        l1.account.address,
        async lease => {
          pending = claims.get();
          if (pending) return;
          if (deployed && (await getFeeJuiceBalance(recipient, node)) >= minimum) {
            settledElsewhere = true;
            return;
          }
          const account = privateKeyToAccount(funderKey());
          const guarded = {
            ...account,
            async signTransaction(request: Parameters<typeof account.signTransaction>[0]) {
              await lease.assertHeld();
              return account.signTransaction(request);
            },
          };
          const writer = createExtendedL1Client(
            [l1Rpc()],
            guarded,
            createEthereumChain([l1Rpc()], environment.chain.chainId).chainInfo,
          );
          const held = await fundersFeeAsset();
          requireValue(
            held >= amount,
            `operations funder ${l1.account.address} holds ${held} of the fee asset ${feeAsset}, not the ${amount} to bridge`,
          );
          const portal = await L1FeeJuicePortalManager.new(node, writer, createLogger('operations-funder'));
          const started = Date.now();
          const claim = await portal.bridgeTokensPublic(recipient, amount, false);
          pending = {
            claimAmount: claim.claimAmount.toString(),
            claimSecret: claim.claimSecret.toString(),
            messageHash: claim.messageHash,
            messageLeafIndex: claim.messageLeafIndex.toString(),
          };
          claims.set(pending);
          // Save the claim before metrics: a local report failure must not lose the bridged funds.
          // The pinned SDK waits for an approval receipt, then the deposit receipt before it returns the claim.
          recordFundingWaits(2, started);
        },
      );
    if (settledElsewhere) {
      console.log(JSON.stringify({ recipient: recipient.toString(), funded: '0' }));
      return;
    }
    requireValue(pending, 'Fee-juice claim is missing after the funder lease');

    await waitForL1ToL2MessageReady(node, Fr.fromHexString(pending.messageHash), { timeoutSeconds: 30 * 60 });
    const payment = new FeeJuicePaymentMethodWithClaim(recipient, {
      claimAmount: BigInt(pending.claimAmount),
      claimSecret: Fr.fromHexString(pending.claimSecret),
      messageLeafIndex: BigInt(pending.messageLeafIndex),
    });
    // A deployed or initializerless account claims with a lone claim call; a Schnorr account claims while deploying.
    const tx = deployed
      ? await wallet.sendTx(await payment.getExecutionPayload(), { from: recipient })
      : await (await account.getDeployMethod()).send({ from: NO_FROM, fee: { paymentMethod: payment } });
    claims.clear();
    console.log(
      JSON.stringify({
        recipient: recipient.toString(),
        feeJuice: (await getFeeJuiceBalance(recipient, node)).toString(),
        funded: pending.claimAmount,
        tx: tx.receipt.txHash.toString(),
      }),
    );
  } finally {
    await wallet.stop();
  }
}
