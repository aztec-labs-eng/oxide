/**
 * Mainnet submission goes through Flashbots Protect in fast mode (`rpc.flashbots.net/fast`) — the only accepted
 * L1 RPC. The relayer treats a locally expired tx as dead and re-submits its operation at the freed nonce, which
 * is only safe against a revert-protecting private relay with a bounded, documented drop window — and Flashbots
 * is currently the only provider that documents one (`?blockRange=N` blocks, checked 2026-08; MEV Blocker and
 * bloXroute Gas Protect revert-protect but leave their windows undocumented, so they are rejected with named
 * errors below). Fast mode is required because default mode forwards only to the Flashbots builder and routinely
 * burns whole expiry windows waiting for it to win a block.
 *
 * Every other chain is a dev/test network on a public mempool: the URL is taken as configured and the timeouts
 * are the static values below.
 */

const ETHEREUM_MAINNET_CHAIN_ID = 1;
const SLOT_MS = 12_000;
/** Dev/test expiry, where txs mine immediately and the window is arbitrary. */
const DEV_TX_TIMEOUT_MS = 30_000;
/** Relay drop window in blocks; 5 slots of 12s ≈ 1 minute. Overridable via `OXIDE_RELAYER_FLASHBOTS_BLOCK_RANGE`. */
export const DEFAULT_FLASHBOTS_BLOCK_RANGE = 5;
/**
 * Local expiry must fire only after the relay's last eligible block. The timeout clock is the latest mined
 * block's timestamp (see `isTxTimedOut`); two slots of margin keep the ordering safe short of 4+ consecutive
 * missed slots directly after submission — a residual race between two of the relayer's own revert-protected
 * txs, resolved by whichever nonce mines.
 */
const EXPIRY_MARGIN_MS = 2 * SLOT_MS;

export interface L1SubmissionRpc {
  /** The submission URL. On mainnet it carries the configured drop window (`?blockRange=N`). */
  l1RpcUrl: string;
  /** Local expiry: on mainnet the relay's drop window plus the missed-slot margin. */
  txTimeoutMs: number;
  /** The priced fee ceiling must survive the whole window the tx is alive for. */
  stallTimeMs: number;
}

const ACCEPTED = 'https://rpc.flashbots.net/fast';
const RATIONALE =
  'the relayer presumes a locally expired tx is dead and re-submits its operation at the freed nonce, which is ' +
  'only safe against a revert-protecting private relay with a documented, bounded drop window';

/**
 * Resolves how this relayer submits L1 txs. On mainnet it validates that `l1RpcUrl` satisfies the submission
 * invariant, applies the configured drop window (`flashbotsBlockRange`, in blocks) to the URL, and derives the
 * local tx timeouts from the same window; it throws when the RPC is unknown or known to violate the invariant.
 * Non-mainnet chains keep the URL untouched and take the static dev/test values.
 */
export function resolveL1SubmissionRpc(
  l1RpcUrl: string,
  chainId: number | bigint,
  flashbotsBlockRange: number,
): L1SubmissionRpc {
  if (Number(chainId) !== ETHEREUM_MAINNET_CHAIN_ID) {
    return {
      l1RpcUrl,
      txTimeoutMs: DEV_TX_TIMEOUT_MS,
      stallTimeMs: DEV_TX_TIMEOUT_MS,
    };
  }

  let url: URL;
  try {
    url = new URL(l1RpcUrl);
  } catch {
    throw new Error(`mainnet submission requires a valid L1 RPC URL; got '${l1RpcUrl}'. Accepted: ${ACCEPTED}.`);
  }

  switch (url.hostname) {
    case 'rpc.flashbots.net':
      return resolveFlashbots(url, flashbotsBlockRange);
    case 'rpc.mevblocker.io':
      throw new Error(
        `MEV Blocker is not an accepted mainnet submission RPC: its revert-protecting endpoints (/noreverts, ` +
          `/fullprivacy, /maxbackruns) have an undocumented drop window, and the other endpoints do not protect ` +
          `against reverts — ${RATIONALE}. Use ${ACCEPTED}.`,
      );
    case 'eth.rpc.blxrbdn.com':
      throw new Error(
        `bloXroute Gas Protect is not an accepted mainnet submission RPC: it protects against reverts but its ` +
          `drop window is undocumented — ${RATIONALE}. Use ${ACCEPTED}.`,
      );
    default:
      throw new Error(
        `'${url.hostname}' is not a known revert-protecting private relay — ${RATIONALE}. Use ${ACCEPTED}.`,
      );
  }
}

function resolveFlashbots(url: URL, blockRange: number): L1SubmissionRpc {
  if (url.pathname !== '/fast' && url.pathname !== '/fast/') {
    throw new Error(
      `Flashbots Protect must be used in fast mode: '${url.pathname}' forwards only to the Flashbots builder, ` +
        `which routinely burns whole expiry windows waiting for it to win a block. Use ${ACCEPTED}.`,
    );
  }

  // The nonce-reuse safety argument needs the local expiry and the relay window to derive from one value, so
  // the URL is not a second place to set it.
  if (url.searchParams.has('blockRange')) {
    throw new Error(
      `the L1 RPC URL must not carry its own blockRange: configure the drop window via ` +
        `OXIDE_RELAYER_FLASHBOTS_BLOCK_RANGE (or --flashbots-block-range) instead, so the relayer's local tx ` +
        `expiry stays derived from the same window.`,
    );
  }

  if (!Number.isInteger(blockRange) || blockRange < 1) {
    throw new Error(`invalid Flashbots block range '${blockRange}': the drop window must be a positive block count.`);
  }

  url.searchParams.set('blockRange', String(blockRange));
  const txTimeoutMs = blockRange * SLOT_MS + EXPIRY_MARGIN_MS;
  return { l1RpcUrl: url.toString(), txTimeoutMs, stallTimeMs: txTimeoutMs };
}
