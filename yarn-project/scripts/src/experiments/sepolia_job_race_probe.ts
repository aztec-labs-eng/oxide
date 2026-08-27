/**
 * Sepolia race test for the "first caller wins, everyone else reverts" job contract (`MockJobRace`), submitted
 * through Flashbots Protect fast mode (default revert protection: no `canRevert`, so a call the relay simulates
 * as reverting should never be mined at all, not mined-and-reverted). Three phases:
 *
 *   1. Conflicting job: both accounts call `runJob` with the *same* job id at roughly the same time. Expect one
 *      receipt with `JobCompleted` and the other tx excluded (no receipt) rather than mined-and-reverted.
 *   2. Independent jobs: account 1 calls `runJob` for several distinct job ids with sequential nonces (from
 *      Protect's authenticated `eth_getTransactionCount("pending")`, which includes in-flight private txs). Use
 *      sequential nonces from Protect's authenticated pending count, fired together. `--phase2-wait-receipt`
 *      submits the next only after the previous receipt. `--phase2-pause-ms=N` spaces sends without waiting.
 *   3. Cancellation of a queued job call: account 1 calls `runJob` for a fresh job id, then immediately submits
 *      the self-transaction cancellation shape at the same nonce, mirroring `sepolia_protect_probe.ts` but for a
 *      contract call instead of a plain transfer.
 *
 * Usage: yarn workspace @oxide/scripts experiments:sepolia-job-race-probe [rpc-url-file] [key1-file] [key2-file] [contractAddress] [blockRange] [--phase N]
 * Defaults to /tmp/infura-sepolia-url, /tmp/private-key-funded-sepolia, /tmp/private-key-funded-sepolia-2, the
 * address written by `sepolia_job_race_setup.ts` (/tmp/sepolia-job-race-address), and blockRange=5. `--phase N`
 * runs only that phase (1, 2, or 3); omit it to run all three. `--mainnet` uses the mainnet Protect host and
 * /tmp/infura-mainnet-url, /tmp/private-key-funded-mainnet, /tmp/private-key-funded-mainnet-2. `--jobs N` on
 * phase 1 creates N shared jobs. `--race-strategy=batch-wait --batch-size=N` models deposit batching: send one
 * sequential-nonce burst, wait until every tx is terminal or its Protect window is past, revalidate `winnerOf`,
 * then send unresolved jobs plus newly collected jobs. It never cancels or replaces. The default
 * `--race-strategy=cancel-retry` preserves the earlier cancellation experiment. Fees are re-quoted before every
 * send. `--fee-pad-a1` / `--fee-pad-a2` add a percent on top of that quote (default 0). The per-account state
 * transitions are written to `/tmp/mainnet-job-race-lifecycle.md` (or the Sepolia path).
 */
import { MockJobRaceAbi } from '@oxide/l1-contracts';

import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  hexToNumber,
  http,
  keccak256,
  parseGwei,
  stringToHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { type Chain, mainnet, sepolia } from 'viem/chains';

interface NetworkConfig {
  chain: Chain;
  protectHost: string;
  statusUrl: string;
  defaultContractFile: string;
}

const SEPOLIA_NETWORK: NetworkConfig = {
  chain: sepolia,
  protectHost: 'rpc-sepolia.flashbots.net',
  statusUrl: 'https://protect-sepolia.flashbots.net/tx/',
  defaultContractFile: '/tmp/sepolia-job-race-address',
};

const MAINNET_NETWORK: NetworkConfig = {
  chain: mainnet,
  protectHost: 'rpc.flashbots.net',
  statusUrl: 'https://protect.flashbots.net/tx/',
  defaultContractFile: '/tmp/mainnet-job-race-address',
};

let network: NetworkConfig = SEPOLIA_NETWORK;
const POLL_INTERVAL_MS = 3_000;
const POLL_ATTEMPTS = 20;
/** Phase 1 keeps polling the loser until Protect leaves PENDING; the window is blockRange plus status-API lag. */
const PHASE1_STATUS_ATTEMPTS = 80;
const RECEIPT_POLL_INTERVAL_MS = 4_000;
const RECEIPT_POLL_ATTEMPTS = 20;
/** Generous for a storage write + one indexed event; the reverting side of a race costs about half this. */
const JOB_CALL_GAS = 100_000n;

/** How Phase 2 submits multiple jobs from one account. */
type Phase2SubmitMode = 'parallel' | 'sequential-pause' | 'sequential-receipt';
type RaceStrategy = 'batch-wait' | 'cancel-retry';

interface Phase2Options {
  mode: Phase2SubmitMode;
  /** Wall-clock gap between RPC sends when `mode` is `sequential-pause`. */
  pauseMs: number;
}

function redactSecrets(text: string, secrets: string[]): string {
  return secrets.reduce((redacted, secret) => (secret ? redacted.split(secret).join('<redacted>') : redacted), text);
}

/** Four random bytes, zero-padded to `bytes32`. ABI still encodes one 32-byte word; zero calldata bytes cost 4 gas, non-zero cost 16. */
function randomJobId(): Hex {
  return `0x${randomBytes(4).toString('hex')}${'00'.repeat(28)}`;
}

function formatJobId(jobId: Hex): string {
  const trimmed = jobId.slice(2).replace(/0+$/, '');
  return trimmed.length === 0 ? '0x00' : `0x${trimmed}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function formatElapsed(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

async function fetchStatus(hash: Hex): Promise<{ status: string } & Record<string, unknown>> {
  const response = await fetch(`${network.statusUrl}${hash}`);
  const text = await response.text();
  try {
    return JSON.parse(text) as { status: string } & Record<string, unknown>;
  } catch {
    return { status: 'PENDING', fetchError: `non-json status HTTP ${response.status}` };
  }
}

interface TrackedTx {
  hash: Hex;
  label: string;
  submittedAt: number;
  finalStatus: string;
  leftPendingAtMs: number | undefined;
  receipt: TransactionReceipt | undefined;
  receiptSeenAtMs: number | undefined;
  inclusionBlockTimestamp: number | undefined;
  maxBlockNumber: number | undefined;
}

/**
 * Polls Protect status and the chain receipt together. Logs every sample. Stops when status leaves PENDING,
 * or when attempts run out. A mined receipt is recorded as soon as it appears; we still wait for the status
 * API so the two clocks can be compared.
 */
async function trackPrivateTx(
  publicClient: PublicClient,
  hash: Hex,
  label: string,
  submittedAt: number,
  attempts: number,
): Promise<TrackedTx> {
  let receipt: TransactionReceipt | undefined;
  let receiptSeenAtMs: number | undefined;
  let leftPendingAtMs: number | undefined;
  let maxBlockNumber: number | undefined;
  let finalStatus = 'PENDING';

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const elapsedMs = Date.now() - submittedAt;
    const [status, head] = await Promise.all([fetchStatus(hash), publicClient.getBlockNumber()]);
    if (maxBlockNumber === undefined && typeof status.maxBlockNumber === 'number') {
      maxBlockNumber = status.maxBlockNumber;
    }
    if (!receipt) {
      receipt = await publicClient.getTransactionReceipt({ hash }).catch(() => undefined);
      if (receipt) {
        receiptSeenAtMs = Date.now() - submittedAt;
      }
    }
    const receiptNote = receipt ? `receipt@block ${receipt.blockNumber}` : 'no receipt';
    console.log(
      `  [${label}] poll ${attempt}/${attempts} (+${formatElapsed(elapsedMs)}, head ${head}): ` +
        `status=${status.status} ${receiptNote} ${JSON.stringify(status)}`,
    );
    finalStatus = status.status;
    if (status.status !== 'PENDING') {
      leftPendingAtMs = elapsedMs;
      break;
    }
    await sleep(POLL_INTERVAL_MS);
  }

  let inclusionBlockTimestamp: number | undefined;
  if (receipt) {
    const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
    inclusionBlockTimestamp = Number(block.timestamp);
  }

  return {
    hash,
    label,
    submittedAt,
    finalStatus,
    leftPendingAtMs,
    receipt,
    receiptSeenAtMs,
    inclusionBlockTimestamp,
    maxBlockNumber,
  };
}

/** Polls the Protect status API until the tx leaves `PENDING` (or attempts run out). */
async function pollUntilResolved(hash: Hex, label: string, sinceMs: number): Promise<void> {
  for (let attempt = 1; attempt <= POLL_ATTEMPTS; attempt++) {
    const status = await fetchStatus(hash);
    const elapsedMs = Date.now() - sinceMs;
    if (status.status !== 'PENDING') {
      console.log(`  [${label}] status left PENDING after ${elapsedMs}ms: ${status.status}`);
      return;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  console.log(`  [${label}] status API still PENDING after ${POLL_ATTEMPTS} polls`);
}

/** Polls the chain for a receipt, bounded, since an excluded/cancelled tx never gets one. */
async function waitForReceiptOrTimeout(
  publicClient: PublicClient,
  hash: Hex,
  label: string,
): Promise<TransactionReceipt | undefined> {
  for (let attempt = 1; attempt <= RECEIPT_POLL_ATTEMPTS; attempt++) {
    const receipt = await publicClient.getTransactionReceipt({ hash }).catch(() => undefined);
    if (receipt) {
      console.log(`  [${label}] receipt in block ${receipt.blockNumber} (status: ${receipt.status})`);
      return receipt;
    }
    await sleep(RECEIPT_POLL_INTERVAL_MS);
  }
  const budgetS = (RECEIPT_POLL_ATTEMPTS * RECEIPT_POLL_INTERVAL_MS) / 1000;
  console.log(`  [${label}] no receipt after ${budgetS}s — excluded (protected) or still pending`);
  return undefined;
}

interface Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** Configurable floor used only when the L1 RPC quotes a smaller tip. */
let minPriorityFee = parseGwei('0.0001');

async function resolveFees(publicClient: PublicClient): Promise<Fees> {
  const fees = await publicClient.estimateFeesPerGas();
  const maxPriorityFeePerGas = fees.maxPriorityFeePerGas > minPriorityFee ? fees.maxPriorityFeePerGas : minPriorityFee;
  const maxFeePerGas = fees.maxFeePerGas > maxPriorityFeePerGas ? fees.maxFeePerGas : maxPriorityFeePerGas * 2n;
  return { maxFeePerGas, maxPriorityFeePerGas };
}

function bumpFees(fees: Fees, factor = 2n): Fees {
  return {
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas * factor,
    maxFeePerGas: fees.maxFeePerGas * factor,
  };
}

/** `padPercent` 0 leaves the quote unchanged; 25 means +25% on both fee caps. */
function applyFeePad(fees: Fees, padPercent: number): Fees {
  if (padPercent <= 0) {
    return fees;
  }
  const num = 100n + BigInt(Math.round(padPercent));
  return {
    maxFeePerGas: (fees.maxFeePerGas * num) / 100n,
    maxPriorityFeePerGas: (fees.maxPriorityFeePerGas * num) / 100n,
  };
}

function formatFees(fees: Fees): string {
  return `maxFee=${fees.maxFeePerGas} tip=${fees.maxPriorityFeePerGas}`;
}

async function quoteFees(publicClient: PublicClient, padPercent: number, replace = false): Promise<Fees> {
  const quoted = applyFeePad(await resolveFees(publicClient), padPercent);
  return replace ? bumpFees(quoted) : quoted;
}

/**
 * Flashbots documents cancel as free (the self-tx is not meant to be mined). A high tip is only a replacement
 * signal so Protect drops the original sooner; `maxFeePerGas` must still cover base fee + tip.
 */
const CANCEL_PRIORITY_FEE = parseGwei('50');

async function quoteCancelFees(publicClient: PublicClient, padPercent: number): Promise<Fees> {
  const quoted = await quoteFees(publicClient, padPercent);
  const tip = quoted.maxPriorityFeePerGas > CANCEL_PRIORITY_FEE ? quoted.maxPriorityFeePerGas : CANCEL_PRIORITY_FEE;
  const maxFeePerGas = quoted.maxFeePerGas + tip > tip * 2n ? quoted.maxFeePerGas + tip : tip * 2n;
  return { maxFeePerGas, maxPriorityFeePerGas: tip };
}

function lifecycleLogPath(): string {
  return network.chain.id === mainnet.id ? '/tmp/mainnet-job-race-lifecycle.md' : '/tmp/sepolia-job-race-lifecycle.md';
}

function submissionUrl(blockRange: number): string {
  return `https://${network.protectHost}/fast?blockRange=${blockRange}&originId=oxide_job_race_probe`;
}

/**
 * `X-Flashbots-Signature` as documented in https://docs.flashbots.net/flashbots-protect/nonce-management :
 * EIP-191 personal-sign of `keccak256(utf8(body)).hex()` (the 0x-prefixed hex string, not the raw 32 bytes).
 */
async function signProtectAuthHeader(account: ReturnType<typeof privateKeyToAccount>, body: string): Promise<string> {
  const hashedBody = keccak256(stringToHex(body));
  const signature = await account.signMessage({ message: hashedBody });
  return `${account.address}:${signature}`;
}

/**
 * Authenticated Protect `eth_getTransactionCount(address, "pending")`. Without this signature Protect only
 * counts public-mempool txs; with it, the result includes this sender's in-flight private submissions.
 */
async function fetchProtectPendingNonce(
  account: ReturnType<typeof privateKeyToAccount>,
  blockRange: number,
): Promise<number> {
  const body = `{"jsonrpc":"2.0","method":"eth_getTransactionCount","params":["${account.address}","pending"],"id":1}`;
  const response = await fetch(submissionUrl(blockRange), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Flashbots-Signature': await signProtectAuthHeader(account, body),
    },
    body,
  });
  const json = (await response.json()) as { result?: Hex; error?: { message: string } };
  if (json.error) {
    throw new Error(`Protect eth_getTransactionCount failed: ${json.error.message}`);
  }
  if (!json.result) {
    throw new Error('Protect eth_getTransactionCount returned no result');
  }
  return Number(hexToNumber(json.result));
}

async function logNonceSources(
  publicClient: PublicClient,
  account: ReturnType<typeof privateKeyToAccount>,
  blockRange: number,
  label: string,
): Promise<number> {
  const [l1Latest, l1Pending, protectPending] = await Promise.all([
    publicClient.getTransactionCount({ address: account.address, blockTag: 'latest' }),
    publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    fetchProtectPendingNonce(account, blockRange),
  ]);
  console.log(
    `  [${label}] nonces — L1 latest: ${l1Latest}, L1 pending: ${l1Pending}, Protect pending: ${protectPending}`,
  );
  return protectPending;
}

function logTrackedTx(tx: TrackedTx, headAtSubmit: bigint): void {
  console.log(`  [${tx.label}] hash ${tx.hash}`);
  console.log(`  [${tx.label}] Protect final status: ${tx.finalStatus}`);
  console.log(
    `  [${tx.label}] left PENDING after: ${
      tx.leftPendingAtMs === undefined ? 'never (still PENDING at last poll)' : formatElapsed(tx.leftPendingAtMs)
    }`,
  );
  console.log(`  [${tx.label}] maxBlockNumber from Protect: ${tx.maxBlockNumber ?? 'unknown'}`);
  if (tx.receipt && tx.inclusionBlockTimestamp !== undefined) {
    const blockLagMs = tx.inclusionBlockTimestamp * 1000 - tx.submittedAt;
    const blocksAfterSubmit = tx.receipt.blockNumber - headAtSubmit;
    console.log(
      `  [${tx.label}] included in block ${tx.receipt.blockNumber} (status ${tx.receipt.status}), ` +
        `${blocksAfterSubmit} block(s) after head-at-submit ${headAtSubmit}`,
    );
    console.log(
      `  [${tx.label}] block timestamp ${new Date(tx.inclusionBlockTimestamp * 1000).toISOString()} ` +
        `(${blockLagMs >= 0 ? '+' : ''}${formatElapsed(blockLagMs)} vs submit wall clock)`,
    );
    console.log(`  [${tx.label}] receipt first observed after ${formatElapsed(tx.receiptSeenAtMs ?? 0)} wall clock`);
  } else {
    console.log(`  [${tx.label}] never mined (no receipt)`);
  }
}

async function runConflictingJobPhase(
  publicClient: PublicClient,
  account1: ReturnType<typeof privateKeyToAccount>,
  account2: ReturnType<typeof privateKeyToAccount>,
  client1: ReturnType<typeof createWalletClient>,
  client2: ReturnType<typeof createWalletClient>,
  contractAddress: Hex,
  fees: Fees,
): Promise<void> {
  console.log('\n=== Phase 1: conflicting job — both accounts call the same job id ===');
  const jobId = randomJobId();
  const headAtSubmit = await publicClient.getBlockNumber();
  console.log(`Job id: ${formatJobId(jobId)}`);
  console.log(`Head at submit: ${headAtSubmit}`);

  const [nonce1, nonce2] = await Promise.all([
    publicClient.getTransactionCount({ address: account1.address, blockTag: 'pending' }),
    publicClient.getTransactionCount({ address: account2.address, blockTag: 'pending' }),
  ]);
  const data = encodeFunctionData({ abi: MockJobRaceAbi, functionName: 'runJob', args: [jobId] });

  const sendA = (async () => {
    const submittedAt = Date.now();
    const hash = await client1.sendTransaction({
      account: account1,
      chain: network.chain,
      to: contractAddress,
      data,
      nonce: nonce1,
      gas: JOB_CALL_GAS,
      ...fees,
    });
    return { hash, submittedAt, returnedAt: Date.now() };
  })();
  const sendB = (async () => {
    const submittedAt = Date.now();
    const hash = await client2.sendTransaction({
      account: account2,
      chain: network.chain,
      to: contractAddress,
      data,
      nonce: nonce2,
      gas: JOB_CALL_GAS,
      ...fees,
    });
    return { hash, submittedAt, returnedAt: Date.now() };
  })();
  const [sentA, sentB] = await Promise.all([sendA, sendB]);
  console.log(`Account 1 tx: ${sentA.hash} (RPC round-trip ${formatElapsed(sentA.returnedAt - sentA.submittedAt)})`);
  console.log(
    `Account 2 tx: ${sentB.hash} (RPC round-trip ${formatElapsed(sentB.returnedAt - sentB.submittedAt)}, ` +
      `submit skew vs account 1: ${sentB.submittedAt - sentA.submittedAt}ms)`,
  );

  const [trackedA, trackedB] = await Promise.all([
    trackPrivateTx(publicClient, sentA.hash, 'account1', sentA.submittedAt, PHASE1_STATUS_ATTEMPTS),
    trackPrivateTx(publicClient, sentB.hash, 'account2', sentB.submittedAt, PHASE1_STATUS_ATTEMPTS),
  ]);

  const winner = await publicClient.readContract({
    address: contractAddress,
    abi: MockJobRaceAbi,
    functionName: 'winnerOf',
    args: [jobId],
  });
  console.log('\n--- Phase 1 timings ---');
  logTrackedTx(trackedA, headAtSubmit);
  logTrackedTx(trackedB, headAtSubmit);
  console.log(`On-chain winnerOf(jobId): ${winner}`);

  const mined = [trackedA, trackedB].filter(tx => tx.receipt);
  const excluded = [trackedA, trackedB].filter(tx => !tx.receipt);
  if (mined.length === 1 && excluded.length === 1) {
    const win = mined[0]!;
    const lose = excluded[0]!;
    console.log(
      `Winner ${win.label} mined in block ${win.receipt!.blockNumber}; receipt seen after ` +
        `${formatElapsed(win.receiptSeenAtMs ?? 0)}; Protect said ${win.finalStatus} after ` +
        `${win.leftPendingAtMs === undefined ? 'never' : formatElapsed(win.leftPendingAtMs)}.`,
    );
    console.log(
      `Loser ${lose.label} was never mined. Protect status ${lose.finalStatus} after ` +
        `${lose.leftPendingAtMs === undefined ? 'still PENDING at last poll' : formatElapsed(lose.leftPendingAtMs)}.`,
    );
  } else {
    console.log(
      `Summary: account1 ${trackedA.receipt ? `included (${trackedA.receipt.status})` : 'excluded'}, ` +
        `account2 ${trackedB.receipt ? `included (${trackedB.receipt.status})` : 'excluded'}.`,
    );
  }
}

interface Phase2SentJob {
  jobId: Hex;
  hash: Hex;
  nonce: number;
  submittedAt: number;
  label: string;
}

type AccountId = 'account1' | 'account2';
type TxKind = 'job' | 'cancel' | 'plug';

interface LifecycleEvent {
  at: number;
  account: AccountId | 'both';
  action: string;
  detail: string;
}

interface TxSnapshot {
  at: number;
  protect: string;
  simError: string | undefined;
  isRevert: boolean;
  receiptBlock: string | undefined;
  note: string | undefined;
}

interface ManagedTx {
  account: AccountId;
  label: string;
  kind: TxKind;
  jobId: Hex | undefined;
  nonce: number;
  hash: Hex;
  submittedAt: number;
  snapshots: TxSnapshot[];
  protectStatus: string;
  simError: string | undefined;
  isRevert: boolean;
  receipt: TransactionReceipt | undefined;
  maxBlockNumber: number | undefined;
}

interface AccountFix {
  /** Pending jobs we cancelled and are waiting for Protect to drop. */
  waitingOn: ManagedTx[] | undefined;
  cancelSentAt: number | undefined;
}

function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

function shortHash(hash: Hex): string {
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

function isProtectRevert(status: { status: string } & Record<string, unknown>): boolean {
  return status.isRevert === true || status.simError === 'ExecutionReverted';
}

function isTerminalProtect(status: string): boolean {
  return status === 'INCLUDED' || status === 'FAILED' || status === 'CANCELLED';
}

function renderLifecycleMarkdown(
  startedAt: number,
  contractAddress: Hex,
  headAtFirstSubmit: bigint,
  blockRange: number,
  jobIds: Hex[],
  accounts: Record<AccountId, Hex>,
  txs: ManagedTx[],
  events: LifecycleEvent[],
  winners: { jobId: Hex; winner: string; block: string | undefined }[],
  headNow: bigint | undefined,
  feePadPercent: Record<AccountId, number>,
  raceStrategy: RaceStrategy,
  batchSize: number,
): string {
  const elapsed = (at: number) => `+${formatElapsed(at - startedAt)}`;
  const lines: string[] = [
    '# Two-account job race — tx lifecycle',
    '',
    `- Network: ${network.chain.name}`,
    `- Contract: \`${contractAddress}\``,
    `- Head at first submit: ${headAtFirstSubmit}` + (headNow === undefined ? '' : ` (last observed head: ${headNow})`),
    `- blockRange: ${blockRange}`,
    `- Race strategy: ${raceStrategy}`,
    `- Batch size: ${batchSize}`,
    `- Minimum priority fee: ${minPriorityFee} wei`,
    `- Fee pad account1: ${feePadPercent.account1}%`,
    `- Fee pad account2: ${feePadPercent.account2}%`,
    `- Started: ${isoTime(startedAt)}`,
    '',
    '## Shared jobs',
    '',
    '| job | id | completed in block | winner |',
    '| --- | --- | --- | --- |',
    ...jobIds.map((id, i) => {
      const row = winners[i];
      const block = row?.block ?? '—';
      const winner = row?.winner ?? '—';
      return `| job${i} | \`${formatJobId(id)}\` | ${block} | \`${winner}\` |`;
    }),
    '',
    '## Actions (both accounts, time order)',
    '',
  ];
  for (const ev of events) {
    lines.push(`- \`${isoTime(ev.at)}\` (${elapsed(ev.at)}) **${ev.account}** — ${ev.action}: ${ev.detail}`);
  }
  if (events.length === 0) {
    lines.push('- (none yet)');
  }

  for (const account of ['account1', 'account2'] as const) {
    const address = accounts[account];
    const mine = txs
      .filter(t => t.account === account)
      .sort((a, b) => a.nonce - b.nonce || a.submittedAt - b.submittedAt);
    lines.push('', `## ${account} (\`${address}\`)`, '');
    const mineEvents = events.filter(e => e.account === account);
    lines.push('### Actions', '');
    if (mineEvents.length === 0) {
      lines.push('- (none yet)', '');
    } else {
      for (const ev of mineEvents) {
        lines.push(`- \`${isoTime(ev.at)}\` (${elapsed(ev.at)}) **${ev.action}**: ${ev.detail}`);
      }
      lines.push('');
    }
    lines.push('### Transactions', '');
    for (const tx of mine) {
      const receipt = tx.receipt ? `block ${tx.receipt.blockNumber} (${tx.receipt.status})` : 'none';
      lines.push(`#### ${tx.label} — nonce ${tx.nonce} — ${tx.kind}`, '');
      lines.push(`- hash: \`${tx.hash}\``);
      if (tx.jobId) {
        lines.push(`- job: \`${formatJobId(tx.jobId)}\``);
      }
      lines.push(`- Protect: ${tx.protectStatus}` + (tx.simError ? ` · simError=${tx.simError}` : ''));
      lines.push(`- revert: ${tx.isRevert}`);
      lines.push(`- receipt: ${receipt}`);
      if (tx.maxBlockNumber !== undefined) {
        lines.push(`- maxBlockNumber: ${tx.maxBlockNumber}`);
      }
      lines.push(
        '',
        '| elapsed | protect | simError | revert | receipt | note |',
        '| --- | --- | --- | --- | --- | --- |',
      );
      for (const snap of tx.snapshots) {
        lines.push(
          `| ${elapsed(snap.at)} | ${snap.protect} | ${snap.simError ?? ''} | ${snap.isRevert} | ${
            snap.receiptBlock ?? ''
          } | ${snap.note ?? ''} |`,
        );
      }
      lines.push('');
    }
  }

  if (winners.length > 0) {
    lines.push('## On-chain winners', '', '| job | winner | completed in block |', '| --- | --- | --- |');
    for (const [i, row] of winners.entries()) {
      lines.push(`| job${i} \`${formatJobId(row.jobId)}\` | \`${row.winner}\` | ${row.block ?? '—'} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** Both accounts call `runJob` for the same job ids with sequential nonces under the selected recovery strategy. */
async function runTwoAccountJobRace(
  publicClient: PublicClient,
  account1: ReturnType<typeof privateKeyToAccount>,
  account2: ReturnType<typeof privateKeyToAccount>,
  client1: ReturnType<typeof createWalletClient>,
  client2: ReturnType<typeof createWalletClient>,
  contractAddress: Hex,
  feePadPercent: Record<AccountId, number>,
  blockRange: number,
  jobCount: number,
  pauseMs: number,
  raceStrategy: RaceStrategy,
  batchSize: number,
): Promise<void> {
  const logPath = lifecycleLogPath();
  const startedAt = Date.now();
  const events: LifecycleEvent[] = [];
  const txs: ManagedTx[] = [];
  const accounts: Record<AccountId, Hex> = { account1: account1.address, account2: account2.address };
  const actors: Record<
    AccountId,
    { account: ReturnType<typeof privateKeyToAccount>; client: ReturnType<typeof createWalletClient> }
  > = {
    account1: { account: account1, client: client1 },
    account2: { account: account2, client: client2 },
  };
  const fixes: Record<AccountId, AccountFix> = {
    account1: { waitingOn: undefined, cancelSentAt: undefined },
    account2: { waitingOn: undefined, cancelSentAt: undefined },
  };
  const handledRevertHashes = new Set<string>();
  const retriedJobKeys = new Set<string>();
  let winners: { jobId: Hex; winner: string; block: string | undefined }[] = [];
  let headNow: bigint | undefined;
  let retrySeq = 0;

  const record = (account: AccountId | 'both', action: string, detail: string) => {
    const ev = { at: Date.now(), account, action, detail };
    events.push(ev);
    console.log(`  [${account}] ${action}: ${detail}`);
  };

  const flushLog = () => {
    writeFileSync(
      logPath,
      renderLifecycleMarkdown(
        startedAt,
        contractAddress,
        headAtFirstSubmit,
        blockRange,
        jobIds,
        accounts,
        txs,
        events,
        winners,
        headNow,
        feePadPercent,
        raceStrategy,
        batchSize,
      ),
    );
  };

  const addTx = (
    account: AccountId,
    label: string,
    kind: TxKind,
    nonce: number,
    hash: Hex,
    submittedAt: number,
    jobId: Hex | undefined,
  ): ManagedTx => {
    const tx: ManagedTx = {
      account,
      label,
      kind,
      jobId,
      nonce,
      hash,
      submittedAt,
      snapshots: [],
      protectStatus: 'SENT',
      simError: undefined,
      isRevert: false,
      receipt: undefined,
      maxBlockNumber: undefined,
    };
    txs.push(tx);
    return tx;
  };

  console.log(
    `\n=== Two-account race: ${jobCount} jobs, both accounts, sequential nonces` +
      (pauseMs > 0 ? `, pause ${pauseMs}ms` : '') +
      `, strategy=${raceStrategy}, batchSize=${batchSize} ===`,
  );
  console.log(`Lifecycle log: ${logPath}`);
  console.log(`Fee pad: account1 ${feePadPercent.account1}%, account2 ${feePadPercent.account2}%`);
  const headAtFirstSubmit = await publicClient.getBlockNumber();
  headNow = headAtFirstSubmit;
  console.log(`Head before first submit: ${headAtFirstSubmit}`);
  const [protectBase1, protectBase2, latest1, latest2] = await Promise.all([
    logNonceSources(publicClient, account1, blockRange, 'account1 before first submit'),
    logNonceSources(publicClient, account2, blockRange, 'account2 before first submit'),
    publicClient.getTransactionCount({ address: account1.address, blockTag: 'latest' }),
    publicClient.getTransactionCount({ address: account2.address, blockTag: 'latest' }),
  ]);
  if (raceStrategy === 'batch-wait' && (protectBase1 > latest1 || protectBase2 > latest2)) {
    throw new Error(
      `batch 1 cannot start: private nonces are still live ` +
        `(account1 latest=${latest1} Protect=${protectBase1}, account2 latest=${latest2} Protect=${protectBase2})`,
    );
  }
  const base1 = raceStrategy === 'batch-wait' ? latest1 : protectBase1;
  const base2 = raceStrategy === 'batch-wait' ? latest2 : protectBase2;
  const jobIds = Array.from({ length: jobCount }, () => randomJobId());
  const firstBatchSize = raceStrategy === 'batch-wait' ? Math.min(batchSize, jobCount) : jobCount;
  console.log(
    `  account1 nonces ${base1}..${base1 + firstBatchSize - 1}, ` +
      `account2 nonces ${base2}..${base2 + firstBatchSize - 1}`,
  );
  flushLog();

  const market = await resolveFees(publicClient);
  const fees1 = applyFeePad(market, feePadPercent.account1);
  const fees2 = applyFeePad(market, feePadPercent.account2);
  const sendJob = async (i: number) => {
    const jobId = jobIds[i]!;
    const data = encodeFunctionData({ abi: MockJobRaceAbi, functionName: 'runJob', args: [jobId] });
    const send1 = (async () => {
      const submittedAt = Date.now();
      const hash = await client1.sendTransaction({
        account: account1,
        chain: network.chain,
        to: contractAddress,
        data,
        nonce: base1 + i,
        gas: JOB_CALL_GAS,
        ...fees1,
      });
      return { hash, submittedAt, nonce: base1 + i };
    })();
    const send2 = (async () => {
      const submittedAt = Date.now();
      const hash = await client2.sendTransaction({
        account: account2,
        chain: network.chain,
        to: contractAddress,
        data,
        nonce: base2 + i,
        gas: JOB_CALL_GAS,
        ...fees2,
      });
      return { hash, submittedAt, nonce: base2 + i };
    })();
    const [a, b] = await Promise.all([send1, send2]);
    return { i, jobId, a, b };
  };

  const firstBatchIndexes = Array.from({ length: firstBatchSize }, (_, i) => i);
  const sent =
    pauseMs > 0
      ? await (async () => {
          const rows = [];
          for (const i of firstBatchIndexes) {
            rows.push(await sendJob(i));
            if (i < firstBatchSize - 1) {
              console.log(`  pausing ${pauseMs}ms before next job...`);
              await sleep(pauseMs);
            }
          }
          return rows;
        })()
      : await Promise.all(firstBatchIndexes.map(sendJob));

  for (const { i, jobId, a, b } of sent.sort((x, y) => x.i - y.i)) {
    addTx('account1', `job${i}-a1`, 'job', a.nonce, a.hash, a.submittedAt, jobId);
    addTx('account2', `job${i}-a2`, 'job', b.nonce, b.hash, b.submittedAt, jobId);
    record('account1', 'SEND', `${`job${i}`} nonce ${a.nonce} ${shortHash(a.hash)} ${formatFees(fees1)}`);
    record(
      'account2',
      'SEND',
      `${`job${i}`} nonce ${b.nonce} ${shortHash(b.hash)} ${formatFees(fees2)} (skew ${b.submittedAt - a.submittedAt}ms)`,
    );
  }
  let batchNumber = 1;
  let currentBatchTxs = [...txs];
  let currentBatchJobIndexes = [...firstBatchIndexes];
  let queuedJobIndexes = Array.from({ length: jobCount - firstBatchSize }, (_, i) => firstBatchSize + i);
  let currentBatchSubmitHead = headAtFirstSubmit;
  let currentBatchStartedAt = Math.min(...sent.flatMap(row => [row.a.submittedAt, row.b.submittedAt]));
  if (raceStrategy === 'batch-wait') {
    record(
      'both',
      'BATCH_SEND',
      `batch ${batchNumber} jobs=[${currentBatchJobIndexes.join(',')}] head=${currentBatchSubmitHead}`,
    );
  }
  flushLog();

  const refreshTx = async (tx: ManagedTx): Promise<void> => {
    const [status, receipt] = await Promise.all([
      fetchStatus(tx.hash),
      tx.receipt
        ? Promise.resolve(tx.receipt)
        : publicClient.getTransactionReceipt({ hash: tx.hash }).catch(() => undefined),
    ]);
    if (receipt) {
      tx.receipt = receipt;
    }
    if (typeof status.maxBlockNumber === 'number') {
      tx.maxBlockNumber = status.maxBlockNumber;
    }
    tx.protectStatus = status.status;
    tx.simError = typeof status.simError === 'string' ? status.simError : undefined;
    tx.isRevert = isProtectRevert(status);
    const prev = tx.snapshots[tx.snapshots.length - 1];
    const receiptBlock = tx.receipt ? String(tx.receipt.blockNumber) : undefined;
    const changed =
      !prev ||
      prev.protect !== tx.protectStatus ||
      prev.simError !== tx.simError ||
      prev.isRevert !== tx.isRevert ||
      prev.receiptBlock !== receiptBlock;
    if (changed) {
      let note: string | undefined;
      if (tx.isRevert && !prev?.isRevert) {
        note = 'first revert observed';
      } else if (prev && prev.protect !== tx.protectStatus) {
        note = `${prev.protect} → ${tx.protectStatus}`;
      }
      tx.snapshots.push({
        at: Date.now(),
        protect: tx.protectStatus,
        simError: tx.simError,
        isRevert: tx.isRevert,
        receiptBlock,
        note,
      });
      if (tx.isRevert && !prev?.isRevert) {
        record(tx.account, 'REVERT', `${tx.label} nonce ${tx.nonce} simError=${tx.simError ?? 'none'}`);
      } else if (tx.protectStatus === 'INCLUDED' && prev?.protect !== 'INCLUDED') {
        record(
          tx.account,
          'INCLUDED',
          `${tx.label} nonce ${tx.nonce}` + (receiptBlock ? ` block ${receiptBlock}` : ''),
        );
      } else if (tx.protectStatus === 'CANCELLED' && prev?.protect !== 'CANCELLED') {
        record(tx.account, 'CANCELLED', `${tx.label} nonce ${tx.nonce}`);
      } else if (tx.protectStatus === 'FAILED' && prev?.protect !== 'FAILED') {
        record(tx.account, 'FAILED', `${tx.label} nonce ${tx.nonce} simError=${tx.simError ?? 'none'}`);
      }
    }
  };

  const jobHasWinner = async (jobId: Hex): Promise<boolean> => {
    const winner = await publicClient.readContract({
      address: contractAddress,
      abi: MockJobRaceAbi,
      functionName: 'winnerOf',
      args: [jobId],
    });
    return winner.toLowerCase() !== '0x0000000000000000000000000000000000000000';
  };

  const sendCancel = async (account: AccountId, target: ManagedTx): Promise<ManagedTx | undefined> => {
    const actor = actors[account];
    const cancelFees = await quoteCancelFees(publicClient, feePadPercent[account]);
    try {
      const submittedAt = Date.now();
      const hash = await actor.client.sendTransaction({
        account: actor.account,
        chain: network.chain,
        to: actor.account.address,
        value: 0n,
        data: '0x',
        nonce: target.nonce,
        gas: 21_000n,
        ...cancelFees,
      });
      const cancel = addTx(account, `cancel-${target.label}`, 'cancel', target.nonce, hash, submittedAt, undefined);
      record(
        account,
        'CANCEL',
        `${target.label} nonce ${target.nonce} ${shortHash(target.hash)} → cancel ${shortHash(hash)} ${formatFees(cancelFees)}`,
      );
      return cancel;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      record(account, 'CANCEL_FAILED', `${target.label} nonce ${target.nonce}: ${message}`);
      return undefined;
    }
  };

  /**
   * Previous strategy: cancel the last follow-up, then send a self-tx at the reverted nonce. Not used; cancel-all
   * plus resubmit is the path under test.
   */
  const plugNonceGap = async (account: AccountId, gap: ManagedTx): Promise<ManagedTx | undefined> => {
    const actor = actors[account];
    const plugFees = await quoteFees(publicClient, feePadPercent[account], true);
    try {
      const submittedAt = Date.now();
      const hash = await actor.client.sendTransaction({
        account: actor.account,
        chain: network.chain,
        to: actor.account.address,
        value: 0n,
        data: '0x',
        nonce: gap.nonce,
        gas: 21_000n,
        ...plugFees,
      });
      const plug = addTx(account, `plug-nonce-${gap.nonce}`, 'plug', gap.nonce, hash, submittedAt, undefined);
      record(account, 'PLUG_GAP', `${gap.label} nonce ${gap.nonce} → plug ${shortHash(hash)} ${formatFees(plugFees)}`);
      return plug;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      record(account, 'PLUG_GAP_FAILED', `${gap.label} nonce ${gap.nonce}: ${message}`);
      return undefined;
    }
  };
  void plugNonceGap;

  const pendingJobs = (account: AccountId): ManagedTx[] =>
    txs.filter(
      t =>
        t.account === account &&
        t.kind === 'job' &&
        !t.receipt &&
        t.protectStatus !== 'INCLUDED' &&
        t.protectStatus !== 'CANCELLED' &&
        t.protectStatus !== 'FAILED',
    );

  /**
   * On revert: cancel the still-pending tail (job1..jobN at their current nonces) and send unbumped retries of
   * those jobs packed at L1 latest. Same Promise.all, no wait. The reverted head is not cancelled — that nonce
   * is the first retry slot.
   */
  const maybeReplaceOnRevert = async (account: AccountId): Promise<void> => {
    const reverted = txs
      .filter(
        t => t.account === account && t.kind === 'job' && t.isRevert && !t.receipt && !handledRevertHashes.has(t.hash),
      )
      .sort((a, b) => a.nonce - b.nonce)[0];
    if (!reverted) {
      return;
    }
    const pending = pendingJobs(account);
    handledRevertHashes.add(reverted.hash);
    for (const t of pending) {
      handledRevertHashes.add(t.hash);
    }

    const actor = actors[account];
    const l1Latest = await publicClient.getTransactionCount({ address: actor.account.address, blockTag: 'latest' });
    const protectPending = await fetchProtectPendingNonce(actor.account, blockRange);

    const latestByJob = new Map<Hex, ManagedTx>();
    for (const t of txs) {
      if (t.account !== account || t.kind !== 'job' || t.jobId === undefined) {
        continue;
      }
      latestByJob.set(t.jobId, t);
    }
    const openJobs: ManagedTx[] = [];
    for (const t of [...latestByJob.values()].sort((a, b) => a.nonce - b.nonce)) {
      if (t.receipt || t.protectStatus === 'INCLUDED') {
        continue;
      }
      if (await jobHasWinner(t.jobId!)) {
        continue;
      }
      openJobs.push(t);
    }

    const retryPlan = openJobs.map((orig, i) => ({ orig, nonce: l1Latest + i }));
    const toCancel = pending.filter(t => t.hash !== reverted.hash);

    record(
      account,
      'CANCEL_AND_RETRY',
      `${reverted.label} reverted; retry ${retryPlan.map(p => `${p.orig.label}@${p.nonce}`).join(', ') || '(none)'}` +
        `; cancel ${toCancel.map(t => `${t.label}@${t.nonce}`).join(', ') || '(none)'}` +
        ` (L1 latest ${l1Latest}, Protect pending ${protectPending})`,
    );

    if (retryPlan.length === 0 && toCancel.length === 0) {
      record(account, 'REPLACE_SKIP', 'no open jobs and no leftover pending');
      return;
    }

    const retryFees = await quoteFees(publicClient, feePadPercent[account]);
    const retries = retryPlan.map(({ orig, nonce }) => {
      retrySeq += 1;
      retriedJobKeys.add(`${account}:${orig.jobId!}`);
      return {
        orig,
        nonce,
        label: `${orig.label.replace(/-retry\d+$/, '')}-retry${retrySeq}`,
      };
    });
    await Promise.all([
      ...toCancel.map(target => sendCancel(account, target)),
      ...retries.map(async ({ orig, nonce, label }) => {
        const jobId = orig.jobId!;
        try {
          const submittedAt = Date.now();
          const hash = await actor.client.sendTransaction({
            account: actor.account,
            chain: network.chain,
            to: contractAddress,
            data: encodeFunctionData({ abi: MockJobRaceAbi, functionName: 'runJob', args: [jobId] }),
            nonce,
            gas: JOB_CALL_GAS,
            ...retryFees,
          });
          addTx(account, label, 'job', nonce, hash, submittedAt, jobId);
          record(
            account,
            'RETRY',
            `${orig.label} → ${label} nonce ${nonce} ${shortHash(hash)} ${formatFees(retryFees)}`,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          record(account, 'RETRY_FAILED', `${orig.label} nonce ${nonce}: ${message}`);
        }
      }),
    ]);
  };

  const maybeFinishCancelAll = async (account: AccountId): Promise<void> => {
    const fix = fixes[account];
    if (!fix.waitingOn || fix.cancelSentAt === undefined) {
      return;
    }
    const dropped = fix.waitingOn.every(t => isTerminalProtect(t.protectStatus) || t.receipt !== undefined);
    const waitedMs = Date.now() - fix.cancelSentAt;
    if (!dropped && waitedMs < 45_000) {
      return;
    }
    if (!dropped) {
      record(
        account,
        'CANCEL_WAIT_TIMEOUT',
        `still pending: ${fix.waitingOn
          .filter(t => !isTerminalProtect(t.protectStatus) && !t.receipt)
          .map(t => `${t.label}=${t.protectStatus}`)
          .join(', ')} after ${formatElapsed(waitedMs)} — resubmit anyway`,
      );
    } else {
      record(account, 'CANCEL_ALL_DROPPED', `all ${fix.waitingOn.length} txs dropped after ${formatElapsed(waitedMs)}`);
    }
    const cancelledIds = new Set(fix.waitingOn.map(t => t.jobId).filter((id): id is Hex => id !== undefined));
    for (const jobId of cancelledIds) {
      retriedJobKeys.delete(`${account}:${jobId}`);
    }
    fix.waitingOn = undefined;
    fix.cancelSentAt = undefined;
    await resubmitOpenJobs(account, 'l1-latest');
  };

  const resubmitOpenJobs = async (account: AccountId, nonceFrom: 'l1-latest' | 'protect-pending'): Promise<void> => {
    const expired = txs.filter(t => {
      if (t.account !== account || t.kind !== 'job' || t.jobId === undefined || t.receipt) {
        return false;
      }
      if (retriedJobKeys.has(`${account}:${t.jobId}`)) {
        return false;
      }
      const latest = [...txs].reverse().find(x => x.account === account && x.kind === 'job' && x.jobId === t.jobId);
      if (!latest || latest.hash !== t.hash) {
        return false;
      }
      if (latest.protectStatus === 'PENDING' || latest.protectStatus === 'SENT') {
        return false;
      }
      return true;
    });
    const seen = new Set<Hex>();
    const toRetry: ManagedTx[] = [];
    for (const tx of expired.sort((a, b) => a.nonce - b.nonce)) {
      const jobId = tx.jobId!;
      if (seen.has(jobId)) {
        continue;
      }
      seen.add(jobId);
      toRetry.push(tx);
    }
    if (toRetry.length === 0) {
      return;
    }

    const actor = actors[account];
    const l1Latest = await publicClient.getTransactionCount({ address: actor.account.address, blockTag: 'latest' });
    const protectPending = await fetchProtectPendingNonce(actor.account, blockRange);
    const nonceStart = nonceFrom === 'l1-latest' ? l1Latest : protectPending;
    let nonce = nonceStart;
    record(
      account,
      'RETRY_BATCH',
      `${toRetry.map(t => t.label).join(', ')} nonceFrom=${nonceFrom} start=${nonceStart}` +
        ` (L1 latest ${l1Latest}, Protect pending ${protectPending})`,
    );

    for (const orig of toRetry) {
      const jobId = orig.jobId!;
      retriedJobKeys.add(`${account}:${jobId}`);
      if (await jobHasWinner(jobId)) {
        record(account, 'SKIP_RETRY', `${orig.label} — winnerOf already set`);
        continue;
      }
      retrySeq += 1;
      const label = `${orig.label.replace(/-retry\d+$/, '')}-retry${retrySeq}`;
      try {
        const retryFees = await quoteFees(publicClient, feePadPercent[account]);
        const submittedAt = Date.now();
        const hash = await actor.client.sendTransaction({
          account: actor.account,
          chain: network.chain,
          to: contractAddress,
          data: encodeFunctionData({ abi: MockJobRaceAbi, functionName: 'runJob', args: [jobId] }),
          nonce,
          gas: JOB_CALL_GAS,
          ...retryFees,
        });
        addTx(account, label, 'job', nonce, hash, submittedAt, jobId);
        record(account, 'RETRY', `${orig.label} → ${label} nonce ${nonce} ${shortHash(hash)} ${formatFees(retryFees)}`);
        nonce += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        record(account, 'RETRY_FAILED', `${orig.label} nonce ${nonce}: ${message}`);
      }
    }
  };

  const jobAttemptOpen = (account: AccountId, jobId: Hex): boolean => {
    const attempts = txs.filter(t => t.account === account && t.kind === 'job' && t.jobId === jobId);
    if (attempts.length === 0) {
      return false;
    }
    const latest = attempts[attempts.length - 1]!;
    if (latest.receipt || latest.protectStatus === 'INCLUDED') {
      return false;
    }
    if (latest.protectStatus === 'PENDING' || latest.protectStatus === 'SENT' || latest.protectStatus === 'UNKNOWN') {
      return true;
    }
    if (latest.isRevert && !handledRevertHashes.has(latest.hash)) {
      return true;
    }
    if (
      (latest.protectStatus === 'FAILED' || latest.protectStatus === 'CANCELLED' || latest.isRevert) &&
      !retriedJobKeys.has(`${account}:${jobId}`)
    ) {
      return true;
    }
    return false;
  };

  const maybeRetryExpired = async (account: AccountId): Promise<void> => {
    if (fixes[account].waitingOn) {
      return;
    }
    await resubmitOpenJobs(account, 'protect-pending');
  };

  const sendBatchWaitRound = async (jobIndexes: number[]): Promise<void> => {
    const nextBatchNumber = batchNumber + 1;
    const submitHead = await publicClient.getBlockNumber();
    const [base1, base2, protect1, protect2, market] = await Promise.all([
      publicClient.getTransactionCount({ address: account1.address, blockTag: 'latest' }),
      publicClient.getTransactionCount({ address: account2.address, blockTag: 'latest' }),
      fetchProtectPendingNonce(account1, blockRange),
      fetchProtectPendingNonce(account2, blockRange),
      resolveFees(publicClient),
    ]);
    if (protect1 > base1 || protect2 > base2) {
      throw new Error(
        `batch ${nextBatchNumber} cannot start: private nonces are still live ` +
          `(account1 latest=${base1} Protect=${protect1}, account2 latest=${base2} Protect=${protect2})`,
      );
    }

    const nextFees1 = applyFeePad(market, feePadPercent.account1);
    const nextFees2 = applyFeePad(market, feePadPercent.account2);
    const rows = await Promise.all(
      jobIndexes.map(async (jobIndex, offset) => {
        const jobId = jobIds[jobIndex]!;
        const data = encodeFunctionData({ abi: MockJobRaceAbi, functionName: 'runJob', args: [jobId] });
        const submittedAt = Date.now();
        const [hash1, hash2] = await Promise.all([
          client1.sendTransaction({
            account: account1,
            chain: network.chain,
            to: contractAddress,
            data,
            nonce: base1 + offset,
            gas: JOB_CALL_GAS,
            ...nextFees1,
          }),
          client2.sendTransaction({
            account: account2,
            chain: network.chain,
            to: contractAddress,
            data,
            nonce: base2 + offset,
            gas: JOB_CALL_GAS,
            ...nextFees2,
          }),
        ]);
        return { jobIndex, jobId, submittedAt, hash1, hash2, nonce1: base1 + offset, nonce2: base2 + offset };
      }),
    );

    const nextBatchTxs: ManagedTx[] = [];
    for (const row of rows.sort((a, b) => a.jobIndex - b.jobIndex)) {
      nextBatchTxs.push(
        addTx(
          'account1',
          `job${row.jobIndex}-a1-b${nextBatchNumber}`,
          'job',
          row.nonce1,
          row.hash1,
          row.submittedAt,
          row.jobId,
        ),
      );
      nextBatchTxs.push(
        addTx(
          'account2',
          `job${row.jobIndex}-a2-b${nextBatchNumber}`,
          'job',
          row.nonce2,
          row.hash2,
          row.submittedAt,
          row.jobId,
        ),
      );
      record(
        'account1',
        'SEND',
        `job${row.jobIndex} batch ${nextBatchNumber} nonce ${row.nonce1} ${shortHash(row.hash1)} ${formatFees(nextFees1)}`,
      );
      record(
        'account2',
        'SEND',
        `job${row.jobIndex} batch ${nextBatchNumber} nonce ${row.nonce2} ${shortHash(row.hash2)} ${formatFees(nextFees2)}`,
      );
    }

    batchNumber = nextBatchNumber;
    currentBatchTxs = nextBatchTxs;
    currentBatchJobIndexes = [...jobIndexes];
    currentBatchSubmitHead = submitHead;
    currentBatchStartedAt = Math.min(...rows.map(row => row.submittedAt));
    record(
      'both',
      'BATCH_SEND',
      `batch ${batchNumber} jobs=[${currentBatchJobIndexes.join(',')}] head=${currentBatchSubmitHead}` +
        ` account1Nonces=${base1}..${base1 + jobIndexes.length - 1}` +
        ` account2Nonces=${base2}..${base2 + jobIndexes.length - 1}`,
    );
  };

  const hasOpenWork = () =>
    Boolean(fixes.account1.waitingOn || fixes.account2.waitingOn) ||
    jobIds.some(jobId => jobAttemptOpen('account1', jobId) || jobAttemptOpen('account2', jobId));

  const monitorPolls = Math.max(100, jobCount * 10);
  let batchWaitDone = false;
  for (let poll = 1; poll <= monitorPolls; poll++) {
    headNow = await publicClient.getBlockNumber();
    const txsToRefresh = raceStrategy === 'batch-wait' ? currentBatchTxs : txs;
    for (const tx of [...txsToRefresh]) {
      await refreshTx(tx);
      await sleep(80);
    }
    if (raceStrategy === 'batch-wait') {
      const observedMaxBlocks = currentBatchTxs
        .map(tx => tx.maxBlockNumber)
        .filter((value): value is number => value !== undefined);
      const deadline =
        observedMaxBlocks.length > 0 ? Math.max(...observedMaxBlocks) : Number(currentBatchSubmitHead) + blockRange + 1;
      const allTerminal = currentBatchTxs.every(
        tx => tx.receipt !== undefined || tx.isRevert || isTerminalProtect(tx.protectStatus),
      );
      const windowPast = Number(headNow) >= deadline;

      if (allTerminal || windowPast) {
        const [latest1, latest2, protect1, protect2] = await Promise.all([
          publicClient.getTransactionCount({ address: account1.address, blockTag: 'latest' }),
          publicClient.getTransactionCount({ address: account2.address, blockTag: 'latest' }),
          fetchProtectPendingNonce(account1, blockRange),
          fetchProtectPendingNonce(account2, blockRange),
        ]);
        if (protect1 > latest1 || protect2 > latest2) {
          record(
            'both',
            'BATCH_BARRIER_WAIT',
            `batch ${batchNumber} ${allTerminal ? 'terminal' : `window passed at ${deadline}`}, but private nonce remains` +
              ` (account1 latest=${latest1} Protect=${protect1}, account2 latest=${latest2} Protect=${protect2})`,
          );
        } else {
          record(
            'both',
            'BATCH_BARRIER',
            `batch ${batchNumber} safe by ${allTerminal ? 'terminal outcomes' : `head ${headNow} >= ${deadline}`}` +
              ` after ${formatElapsed(Date.now() - currentBatchStartedAt)}`,
          );
          const winnerFlags = await Promise.all(currentBatchJobIndexes.map(index => jobHasWinner(jobIds[index]!)));
          const rollover = currentBatchJobIndexes.filter((_, i) => !winnerFlags[i]);
          const completed = currentBatchJobIndexes.filter((_, i) => winnerFlags[i]);
          record(
            'both',
            'BATCH_CLASSIFY',
            `batch ${batchNumber} completed=[${completed.join(',') || 'none'}]` +
              ` rollover=[${rollover.join(',') || 'none'}] queuedNew=[${queuedJobIndexes.join(',') || 'none'}]`,
          );
          queuedJobIndexes = [...new Set([...rollover, ...queuedJobIndexes])];
          const nextJobIndexes = queuedJobIndexes.splice(0, batchSize);
          if (nextJobIndexes.length === 0) {
            record('both', 'MONITOR_DONE', `all ${jobCount} jobs resolved after batch ${batchNumber}`);
            batchWaitDone = true;
          } else {
            await sendBatchWaitRound(nextJobIndexes);
          }
        }
      }
    } else {
      for (const account of ['account1', 'account2'] as const) {
        await maybeFinishCancelAll(account);
        await maybeReplaceOnRevert(account);
        await maybeRetryExpired(account);
      }
    }
    flushLog();
    const pending = txs.filter(t => !isTerminalProtect(t.protectStatus) && !t.receipt);
    console.log(
      `  [monitor] poll ${poll}/${monitorPolls} head ${headNow}: ${txs.length} txs, ${pending.length} still open`,
    );
    if (batchWaitDone) {
      break;
    }
    if (raceStrategy === 'cancel-retry' && !hasOpenWork()) {
      record('both', 'MONITOR_DONE', `no open job work at poll ${poll}`);
      break;
    }
    await sleep(POLL_INTERVAL_MS);
  }

  winners = [];
  for (const jobId of jobIds) {
    const winner = await publicClient.readContract({
      address: contractAddress,
      abi: MockJobRaceAbi,
      functionName: 'winnerOf',
      args: [jobId],
    });
    const mined = txs.find(t => t.kind === 'job' && t.jobId === jobId && t.receipt);
    winners.push({
      jobId,
      winner,
      block: mined?.receipt ? String(mined.receipt.blockNumber) : undefined,
    });
  }
  flushLog();
  const unresolvedJobs = winners.filter(row => row.winner === '0x0000000000000000000000000000000000000000');
  if (unresolvedJobs.length > 0) {
    throw new Error(`${unresolvedJobs.length}/${jobCount} jobs remain unresolved after ${monitorPolls} monitor polls`);
  }

  console.log(`\nLifecycle log written to ${logPath}`);
  console.log('\n--- Two-account race per-tx outcome ---');
  for (const tx of txs) {
    const receipt = tx.receipt ? `block ${tx.receipt.blockNumber} ${tx.receipt.status}` : 'no receipt';
    console.log(
      `  ${tx.label} nonce ${tx.nonce} ${tx.kind}: Protect=${tx.protectStatus}` +
        `${tx.simError ? ` sim=${tx.simError}` : ''}${tx.isRevert ? ' REVERT' : ''} ${receipt}`,
    );
  }
  console.log('\n--- Two-account race per-job winner ---');
  for (const [i, row] of winners.entries()) {
    const pair = txs.filter(t => t.kind === 'job' && t.jobId === row.jobId);
    const mined = pair.filter(t => t.receipt).map(t => `${t.label}@${t.receipt!.blockNumber}`);
    console.log(
      `  job${i} ${formatJobId(row.jobId)}: winnerOf=${row.winner}` +
        `; completed in block ${row.block ?? '—'}` +
        `; mined: ${mined.join(', ') || 'none'}`,
    );
  }
}

async function runIndependentJobsPhase(
  publicClient: PublicClient,
  account1: ReturnType<typeof privateKeyToAccount>,
  client1: ReturnType<typeof createWalletClient>,
  contractAddress: Hex,
  fees: Fees,
  phase2: Phase2Options,
  blockRange: number,
  jobCount = 5,
): Promise<void> {
  console.log(
    `\n=== Phase 2: ${jobCount} independent jobs from account 1 (submit mode: ${phase2.mode}` +
      (phase2.mode === 'sequential-pause' ? `, pause ${phase2.pauseMs}ms` : '') +
      ') ===',
  );
  const headAtFirstSubmit = await publicClient.getBlockNumber();
  console.log(`Head before first submit: ${headAtFirstSubmit}`);
  await logNonceSources(publicClient, account1, blockRange, 'before first submit');

  const jobIds = Array.from({ length: jobCount }, () => randomJobId());
  const sent: Phase2SentJob[] = [];

  if (phase2.mode === 'parallel') {
    const baseNonce = await fetchProtectPendingNonce(account1, blockRange);
    console.log(
      `  parallel burst: base Protect pending nonce ${baseNonce}, assigning ${baseNonce}..${baseNonce + jobCount - 1}`,
    );
    const parallel = await Promise.all(
      jobIds.map(async (jobId, i) => {
        const nonce = baseNonce + i;
        const submittedAt = Date.now();
        const hash = await client1.sendTransaction({
          account: account1,
          chain: network.chain,
          to: contractAddress,
          data: encodeFunctionData({ abi: MockJobRaceAbi, functionName: 'runJob', args: [jobId] }),
          nonce,
          gas: JOB_CALL_GAS,
          ...fees,
        });
        return { jobId, hash, nonce, submittedAt, label: `job${i}` };
      }),
    );
    sent.push(...parallel);
  } else {
    const baseNonce = await fetchProtectPendingNonce(account1, blockRange);
    console.log(
      `  sequential: base Protect pending nonce ${baseNonce}, assigning ${baseNonce}..${baseNonce + jobCount - 1}`,
    );
    for (let i = 0; i < jobCount; i++) {
      const jobId = jobIds[i]!;
      const nonce =
        phase2.mode === 'sequential-receipt' ? await fetchProtectPendingNonce(account1, blockRange) : baseNonce + i;
      await logNonceSources(publicClient, account1, blockRange, `before job${i} submit (using ${nonce})`);
      const submittedAt = Date.now();
      const hash = await client1.sendTransaction({
        account: account1,
        chain: network.chain,
        to: contractAddress,
        data: encodeFunctionData({ abi: MockJobRaceAbi, functionName: 'runJob', args: [jobId] }),
        nonce,
        gas: JOB_CALL_GAS,
        ...fees,
      });
      sent.push({ jobId, hash, nonce, submittedAt, label: `job${i}` });
      console.log(`  submitted ${sent[sent.length - 1]!.label}: tx ${hash}, nonce ${nonce}`);

      if (phase2.mode === 'sequential-receipt') {
        const receipt = await waitForReceiptOrTimeout(publicClient, hash, `job${i}`);
        if (!receipt) {
          console.log(`  [job${i}] no receipt before next submit — stopping early`);
          break;
        }
        console.log(`  [job${i}] receipt in block ${receipt.blockNumber}; sending next`);
      } else if (i < jobCount - 1 && phase2.pauseMs > 0) {
        console.log(`  pausing ${phase2.pauseMs}ms before next submit...`);
        await sleep(phase2.pauseMs);
      }
    }
  }

  const assignedNonces = sent.map(s => s.nonce);
  const uniqueNonces = new Set(assignedNonces);
  if (uniqueNonces.size !== assignedNonces.length) {
    console.log(`WARNING: duplicate nonces in this run: ${JSON.stringify(assignedNonces)}`);
  } else {
    console.log(`Assigned nonces (all distinct): ${JSON.stringify(assignedNonces)}`);
  }

  for (const row of sent) {
    console.log(`  ${row.label} (${formatJobId(row.jobId)}): tx ${row.hash}, nonce ${row.nonce}`);
  }

  const tracked = await Promise.all(
    sent.map(row => trackPrivateTx(publicClient, row.hash, row.label, row.submittedAt, POLL_ATTEMPTS)),
  );

  console.log('\n--- Phase 2 per-tx outcome ---');
  for (const tx of tracked) {
    logTrackedTx(tx, headAtFirstSubmit);
  }
  const blockNumbers = tracked.map(t => t.receipt?.blockNumber ?? 'excluded');
  console.log(`Block numbers: ${JSON.stringify(blockNumbers.map(b => (typeof b === 'bigint' ? b.toString() : b)))}`);
  const statusSummary = tracked.map(t => `${t.label}=${t.finalStatus}${t.receipt ? '+mined' : ''}`).join(', ');
  console.log(`Protect status summary: ${statusSummary}`);
}

async function runCancellationPhase(
  publicClient: PublicClient,
  account1: ReturnType<typeof privateKeyToAccount>,
  client1: ReturnType<typeof createWalletClient>,
  contractAddress: Hex,
  fees: Fees,
): Promise<void> {
  console.log('\n=== Phase 3: cancel a queued job call at the same nonce ===');
  const jobId = randomJobId();
  console.log(`Job id: ${formatJobId(jobId)}`);
  const nonce = await publicClient.getTransactionCount({ address: account1.address, blockTag: 'pending' });

  const txHash = await client1.sendTransaction({
    account: account1,
    chain: network.chain,
    to: contractAddress,
    data: encodeFunctionData({ abi: MockJobRaceAbi, functionName: 'runJob', args: [jobId] }),
    nonce,
    gas: JOB_CALL_GAS,
    ...fees,
  });
  console.log(`Job call tx: ${txHash}`);

  const cancelHash = await client1.sendTransaction({
    account: account1,
    chain: network.chain,
    to: account1.address,
    value: 0n,
    data: '0x',
    nonce,
    gas: 21_000n,
    ...fees,
  });
  const cancelSubmittedAt = Date.now();
  console.log(`Cancellation carrier tx: ${cancelHash}`);

  await pollUntilResolved(txHash, 'jobCall', cancelSubmittedAt);
  const receipt = await waitForReceiptOrTimeout(publicClient, txHash, 'jobCall');
  const winner = await publicClient.readContract({
    address: contractAddress,
    abi: MockJobRaceAbi,
    functionName: 'winnerOf',
    args: [jobId],
  });
  console.log(`On-chain winnerOf(jobId): ${winner}`);
  console.log(
    receipt
      ? `Job call WAS mined (status: ${receipt.status}) — cancellation did not prevent inclusion.`
      : 'Job call was NOT mined — cancellation appears to have worked, or it is still pending.',
  );
}

async function run(
  rpcUrl: string,
  key1: Hex,
  key2: Hex | undefined,
  contractAddress: Hex,
  blockRange: number,
  phases: Set<number>,
  phase2: Phase2Options,
  jobs: number,
  feePadPercent: Record<AccountId, number>,
  raceStrategy: RaceStrategy,
  batchSize: number,
): Promise<void> {
  const account1 = privateKeyToAccount(key1);
  const account2 = key2 ? privateKeyToAccount(key2) : undefined;
  console.log(`Account 1: ${account1.address}`);
  if (account2) {
    console.log(`Account 2: ${account2.address}`);
  }
  console.log(`Contract: ${contractAddress}`);
  console.log(`Network: ${network.chain.name}`);
  console.log(`blockRange: ${blockRange}`);
  console.log(`Minimum priority fee: ${minPriorityFee} wei`);

  const publicClient = createPublicClient({ chain: network.chain, transport: http(rpcUrl) });
  const client1 = createWalletClient({
    account: account1,
    chain: network.chain,
    transport: http(submissionUrl(blockRange)),
  });
  const client2 = account2
    ? createWalletClient({ account: account2, chain: network.chain, transport: http(submissionUrl(blockRange)) })
    : undefined;

  const balance1 = await publicClient.getBalance({ address: account1.address });
  const balance2 = account2 ? await publicClient.getBalance({ address: account2.address }) : undefined;
  console.log(
    `Balance 1: ${formatEther(balance1)} ETH` +
      (balance2 === undefined ? '' : `, balance 2: ${formatEther(balance2)} ETH`),
  );
  if (balance1 === 0n) {
    throw new Error('account 1 has no ETH');
  }
  if (phases.has(1) && (account2 === undefined || balance2 === 0n)) {
    throw new Error('phase 1 needs a funded second account');
  }

  const fees = await resolveFees(publicClient);
  console.log(`maxFeePerGas: ${fees.maxFeePerGas}, maxPriorityFeePerGas: ${fees.maxPriorityFeePerGas}`);

  if (phases.has(1)) {
    if (jobs > 1) {
      const pauseMs = phase2.mode === 'sequential-pause' ? phase2.pauseMs : 0;
      await runTwoAccountJobRace(
        publicClient,
        account1,
        account2!,
        client1,
        client2!,
        contractAddress,
        feePadPercent,
        blockRange,
        jobs,
        pauseMs,
        raceStrategy,
        batchSize,
      );
    } else {
      await runConflictingJobPhase(publicClient, account1, account2!, client1, client2!, contractAddress, fees);
    }
  }
  if (phases.has(2)) {
    await runIndependentJobsPhase(publicClient, account1, client1, contractAddress, fees, phase2, blockRange);
  }
  if (phases.has(3)) {
    await runCancellationPhase(publicClient, account1, client1, contractAddress, fees);
  }
}

interface ParsedCli {
  rest: string[];
  phases: Set<number>;
  phase2: Phase2Options;
  mainnet: boolean;
  jobs: number;
  feePadPercent: Record<AccountId, number>;
  raceStrategy: RaceStrategy;
  batchSize: number;
  minTipGwei: string;
}

/** Pulls flags out of argv so positional defaults stay in place. */
function parseCli(argv: string[]): ParsedCli {
  const phases = new Set<number>();
  const rest: string[] = [];
  let phase2Mode: Phase2SubmitMode = 'parallel';
  let phase2PauseMs = 0;
  let mainnetFlag = false;
  let jobs = 1;
  let feePadA1 = 0;
  let feePadA2 = 0;
  let raceStrategy: RaceStrategy = 'cancel-retry';
  let batchSize = 6;
  let minTipGwei = '0.0001';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--phase') {
      const value = argv[++i];
      if (value) {
        phases.add(Number(value));
      }
      continue;
    }
    if (arg.startsWith('--phase=')) {
      phases.add(Number(arg.slice('--phase='.length)));
      continue;
    }
    if (arg === '--jobs') {
      const value = argv[++i];
      if (value) {
        jobs = Number(value);
      }
      continue;
    }
    if (arg.startsWith('--jobs=')) {
      jobs = Number(arg.slice('--jobs='.length));
      continue;
    }
    if (arg === '--batch-size') {
      const value = argv[++i];
      if (value) {
        batchSize = Number(value);
      }
      continue;
    }
    if (arg.startsWith('--batch-size=')) {
      batchSize = Number(arg.slice('--batch-size='.length));
      continue;
    }
    if (arg === '--min-tip-gwei') {
      const value = argv[++i];
      if (value) {
        minTipGwei = value;
      }
      continue;
    }
    if (arg.startsWith('--min-tip-gwei=')) {
      minTipGwei = arg.slice('--min-tip-gwei='.length);
      continue;
    }
    if (arg === '--race-strategy') {
      const value = argv[++i];
      if (value === 'batch-wait' || value === 'cancel-retry') {
        raceStrategy = value;
      } else {
        throw new Error(`invalid race strategy '${value}'; expected batch-wait or cancel-retry`);
      }
      continue;
    }
    if (arg.startsWith('--race-strategy=')) {
      const value = arg.slice('--race-strategy='.length);
      if (value === 'batch-wait' || value === 'cancel-retry') {
        raceStrategy = value;
      } else {
        throw new Error(`invalid race strategy '${value}'; expected batch-wait or cancel-retry`);
      }
      continue;
    }
    if (arg === '--fee-pad-a1') {
      const value = argv[++i];
      if (value) {
        feePadA1 = Number(value);
      }
      continue;
    }
    if (arg.startsWith('--fee-pad-a1=')) {
      feePadA1 = Number(arg.slice('--fee-pad-a1='.length));
      continue;
    }
    if (arg === '--fee-pad-a2') {
      const value = argv[++i];
      if (value) {
        feePadA2 = Number(value);
      }
      continue;
    }
    if (arg.startsWith('--fee-pad-a2=')) {
      feePadA2 = Number(arg.slice('--fee-pad-a2='.length));
      continue;
    }
    if (arg === '--mainnet') {
      mainnetFlag = true;
      continue;
    }
    if (arg === '--phase2-parallel') {
      phase2Mode = 'parallel';
      continue;
    }
    if (arg === '--phase2-wait-receipt') {
      phase2Mode = 'sequential-receipt';
      continue;
    }
    if (arg === '--phase2-pause-ms') {
      const value = argv[++i];
      if (value) {
        phase2PauseMs = Number(value);
        phase2Mode = 'sequential-pause';
      }
      continue;
    }
    if (arg.startsWith('--phase2-pause-ms=')) {
      phase2PauseMs = Number(arg.slice('--phase2-pause-ms='.length));
      phase2Mode = 'sequential-pause';
      continue;
    }
    rest.push(arg);
  }
  if (phases.size === 0) {
    phases.add(1);
    phases.add(2);
    phases.add(3);
  }
  if (!Number.isInteger(jobs) || jobs < 1) {
    throw new Error(`invalid job count '${jobs}'; expected a positive integer`);
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`invalid batch size '${batchSize}'; expected a positive integer`);
  }
  try {
    parseGwei(minTipGwei);
  } catch {
    throw new Error(`invalid minimum tip '${minTipGwei}'; expected a gwei amount`);
  }
  return {
    rest,
    phases,
    phase2: { mode: phase2Mode, pauseMs: phase2PauseMs },
    mainnet: mainnetFlag,
    jobs,
    feePadPercent: { account1: feePadA1, account2: feePadA2 },
    raceStrategy,
    batchSize,
    minTipGwei,
  };
}

async function main(): Promise<void> {
  const {
    rest,
    phases,
    phase2,
    mainnet: useMainnet,
    jobs,
    feePadPercent,
    raceStrategy,
    batchSize,
    minTipGwei,
  } = parseCli(process.argv.slice(2));
  network = useMainnet ? MAINNET_NETWORK : SEPOLIA_NETWORK;
  minPriorityFee = parseGwei(minTipGwei);
  const rpcUrlFile = rest[0] ?? (useMainnet ? '/tmp/infura-mainnet-url' : '/tmp/infura-sepolia-url');
  const key1File = rest[1] ?? (useMainnet ? '/tmp/private-key-funded-mainnet' : '/tmp/private-key-funded-sepolia');
  const key2File = rest[2] ?? (useMainnet ? '/tmp/private-key-funded-mainnet-2' : '/tmp/private-key-funded-sepolia-2');
  const contractAddressArg = rest[3];
  const blockRange = rest[4] ? Number(rest[4]) : 5;

  const rpcUrl = readFileSync(rpcUrlFile, 'utf8').trim();
  const key1 = readFileSync(key1File, 'utf8').trim() as Hex;
  const key2 = key2File ? (readFileSync(key2File, 'utf8').trim() as Hex) : undefined;
  const contractAddress = (contractAddressArg ?? readFileSync(network.defaultContractFile, 'utf8').trim()) as Hex;
  const secrets = [rpcUrl, key1, ...(key2 ? [key2] : [])];

  try {
    await run(
      rpcUrl,
      key1,
      key2,
      contractAddress,
      blockRange,
      phases,
      phase2,
      jobs,
      feePadPercent,
      raceStrategy,
      batchSize,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(message, secrets));
  }
}

main().catch(err => {
  console.error(`Probe failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
