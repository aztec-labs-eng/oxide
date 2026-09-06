/**
 * Resolves the *submission* URL only; reads use `--read-l1-rpc`, which `assertNotFlashbots` keeps off the relay,
 * and `createRelayerSubmission` routes the two.
 *
 * The relayer treats a locally expired tx as dead and re-submits at the freed nonce, which is only safe against a
 * revert-protecting relay with a bounded, documented drop window. Flashbots is currently the only provider that
 * documents one (`?blockRange=N`, checked 2026-08), hence the fixed URL and the single operator knob
 * (`--flashbots-block-range`) that the local expiry derives from. Fast mode is required: default mode forwards
 * only to the Flashbots builder and burns whole expiry windows waiting for it to win a block.
 *
 * Sepolia has no Protect path. Its validators build blocks locally — no MEV-boost builder won any of 150
 * consecutive blocks (checked 2026-09) — so a private submission is never included there. Sepolia submits through
 * its read RPC on the same block window, which keeps the batcher's window and the local expiry one number. A chain
 * with no 12s slots (local anvil) also submits through its read RPC, with static timeouts.
 */
/** Protect's endpoints all sit under this domain, one host per chain. */
const FLASHBOTS_DOMAIN = 'flashbots.net';
/**
 * The Protect host per chain id; all hosts run the same server, so the chain id only selects the host. A chain
 * that is absent has no Protect endpoint and submits through its read RPC.
 */
const PROTECT_HOSTS = new Map<number, string>([[1, 'rpc.flashbots.net']]);
const PROTECT_TX_STATUS_HOSTS = new Map<number, string>([[1, 'protect.flashbots.net']]);
/** Chains with 12s slots, where one block window converts to one duration: mainnet and Sepolia. */
const TWELVE_SECOND_SLOT_CHAIN_IDS = new Set<number>([1, 11155111]);
/** Sepolia and mainnet both run 12s slots, so one constant serves the expiry maths on either. */
const SLOT_MS = 12_000;
/** Relay drop window in blocks; 5 slots of 12s ≈ 1 minute. Overridable via `OXIDE_RELAYER_FLASHBOTS_BLOCK_RANGE`. */
export const DEFAULT_FLASHBOTS_BLOCK_RANGE = 5;
/**
 * Tags submissions as ours (`X-Flashbots-Origin`), the handle Flashbots supports an integrator by. Txs that
 * silently miss the drop window leave no queryable trace, so this is the only starting point for an incident
 * conversation with them.
 */
const SUBMISSION_ORIGIN_ID = 'zk_money_relayer';
/**
 * Local expiry must fire only after the relay's last eligible block, or the relayer frees a nonce a still-live tx
 * can spend. Expiry compares mined-block timestamps (`L1TxUtils.isTxTimedOut`) while the relay caps inclusion at
 * `blockNumber + 1 + blockRange` (`rpc-endpoint`'s `server/request_processor.go`, checked 2026-08), so missed
 * slots separate the two clocks: timestamps advance per slot, block numbers only per block.
 *
 * A margin of `k` slots is therefore exactly the missed-slot budget — `k = 4` is safe unless 4 slots are missed
 * inside the window, or 3 when the relay's block read runs one ahead of ours.
 *
 * The submission batcher bounds a read-RPC batch by the same `blockNumber + 1 + blockRange`, so the margin serves
 * a 12s-slot chain without Protect on the same terms.
 */
const EXPIRY_MARGIN_MS = 4 * SLOT_MS;

/** How long the relayer lets an L1 tx live, in the two fields `L1TxUtils` reads it from. */
export interface SubmissionTimeouts {
  /** Local expiry: the block window plus the missed-slot margin on a 12s-slot chain. */
  txTimeoutMs: number;
  /** The priced fee ceiling must survive the whole window the tx is alive for. */
  stallTimeMs: number;
}

/**
 * Submission through Protect, on a chain that has an endpoint. The drop window in the URL and the local expiry
 * are one block range read twice, so they resolve together and never travel apart.
 */
export interface ProtectSubmission extends SubmissionTimeouts {
  /** The URL that receives `eth_sendRawTransaction`, carrying the drop window (`?blockRange=N`). */
  submissionL1RpcUrl: string;
  /** Base URL for Protect tx-status reads. */
  protectTxStatusUrl: string;
}

/**
 * Timeouts for a chain with no 12s slots (local anvil), which submits through its read RPC. No relay drops a tx
 * there, so the window is arbitrary and only has to be finite.
 */
export const PUBLIC_MEMPOOL_TIMEOUTS: SubmissionTimeouts = { txTimeoutMs: 30_000, stallTimeMs: 30_000 };

/**
 * Rejects a Flashbots URL configured as the relayer's read RPC. Protect meters reads (200 / IP / 5 min, checked
 * 2026-08) while leaving `eth_sendRawTransaction` unlimited, so reading from it is always a misconfiguration —
 * on every Protect host, not just the mainnet one.
 */
export function assertNotFlashbots(readL1RpcUrl: string): void {
  let url: URL;
  try {
    url = new URL(readL1RpcUrl);
  } catch {
    throw new Error(`the L1 RPC URL must be a valid URL; got '${readL1RpcUrl}'.`);
  }

  if (url.hostname === FLASHBOTS_DOMAIN || url.hostname.endsWith(`.${FLASHBOTS_DOMAIN}`)) {
    throw new Error(
      `Flashbots Protect is not an L1 read RPC: it meters reads and exists to accept submissions. Give ` +
        `--read-l1-rpc (READ_L1_RPC_URL) a normal RPC; submission goes to Protect on its own, on every chain ` +
        `that has an endpoint.`,
    );
  }
}

/** The timeouts one block window converts to on a 12s-slot chain: the window plus the missed-slot margin. */
function windowTimeouts(flashbotsBlockRange: number): SubmissionTimeouts {
  if (!Number.isInteger(flashbotsBlockRange) || flashbotsBlockRange < 1) {
    throw new Error(
      `invalid Flashbots block range '${flashbotsBlockRange}': the drop window must be a positive block count.`,
    );
  }
  const txTimeoutMs = flashbotsBlockRange * SLOT_MS + EXPIRY_MARGIN_MS;
  return { txTimeoutMs, stallTimeMs: txTimeoutMs };
}

/**
 * Resolves how this relayer submits L1 txs on `chainId`: a fast-mode URL carrying `flashbotsBlockRange` as the
 * drop window, plus the timeouts derived from that same window. Undefined on a chain with no Protect endpoint,
 * which submits through its read RPC with no split and takes `resolveReadRpcSubmissionTimeouts`.
 */
export function resolveProtectSubmission(
  chainId: number | bigint,
  flashbotsBlockRange: number,
): ProtectSubmission | undefined {
  const host = PROTECT_HOSTS.get(Number(chainId));
  const txStatusHost = PROTECT_TX_STATUS_HOSTS.get(Number(chainId));
  if (host === undefined || txStatusHost === undefined) {
    return undefined;
  }

  const url = new URL(`https://${host}/fast`);
  url.searchParams.set('blockRange', String(flashbotsBlockRange));
  url.searchParams.set('originId', SUBMISSION_ORIGIN_ID);
  return {
    submissionL1RpcUrl: url.toString(),
    protectTxStatusUrl: `https://${txStatusHost}/tx/`,
    ...windowTimeouts(flashbotsBlockRange),
  };
}

/**
 * Timeouts for a chain that submits through its read RPC. A 12s-slot chain (Sepolia) takes the block window's
 * duration, so the batcher's window and the local expiry stay one number; any other chain takes the static
 * dev/test timeouts.
 */
export function resolveReadRpcSubmissionTimeouts(
  chainId: number | bigint,
  flashbotsBlockRange: number,
): SubmissionTimeouts {
  return TWELVE_SECOND_SLOT_CHAIN_IDS.has(Number(chainId))
    ? windowTimeouts(flashbotsBlockRange)
    : PUBLIC_MEMPOOL_TIMEOUTS;
}
