import { apiFetch, statusReason } from '../api.js';
import { QuoteError } from '../types.js';

/** Iris, on mainnet. */
export const CCTP_API_URL = 'https://iris-api.circle.com';
// Sepolia has the same domain.
export const CCTP_ETHEREUM_DOMAIN = 0;

export type CctpApiOptions = {
  /** Default `CCTP_API_URL`. */
  baseUrl?: string;
};

/** An entry of `GET /v2/burn/USDC/fees`. */
export type CctpFee = {
  finalityThreshold: number;
  /** Basis points of the burn amount. Can be fractional. */
  minimumFee: number;
  /** USDC units, by gas price tier. Absent where Circle does not forward. */
  forwardFee?: { low: bigint; med: bigint; high: bigint };
};

export async function fetchCctpFees(
  destination: { domain: number; hyperCoreDeposit?: boolean },
  options: CctpApiOptions = {},
): Promise<CctpFee[]> {
  const hyperCoreDeposit = destination.hyperCoreDeposit ? '&hyperCoreDeposit=true' : '';
  const response = await cctpGet(
    `/v2/burn/USDC/fees/${CCTP_ETHEREUM_DOMAIN}/${destination.domain}?forward=true${hyperCoreDeposit}`,
    options,
  );
  if (!response.ok) {
    throw new QuoteError(statusReason(response.status), `CCTP fees returned ${response.status}`);
  }
  const body: {
    finalityThreshold: number;
    minimumFee: number;
    forwardFee?: { low: number; med: number; high: number };
  }[] = await response.json();
  return body.map(({ finalityThreshold, minimumFee, forwardFee }) => ({
    finalityThreshold,
    minimumFee,
    forwardFee: forwardFee && {
      low: BigInt(forwardFee.low),
      med: BigInt(forwardFee.med),
      high: BigInt(forwardFee.high),
    },
  }));
}

/** The protocol fee at `burnAmount`, rounded up, plus the high forwarding fee. */
export function cctpMaxFee(fee: CctpFee, burnAmount: bigint): bigint {
  if (!fee.forwardFee) {
    throw new QuoteError('config', `CCTP fees have no forwardFee at finality ${fee.finalityThreshold}`);
  }
  const minimumFee = BigInt(Math.ceil(Number((fee.minimumFee * MINIMUM_FEE_SCALE).toFixed(6))));
  const denominator = BPS_DENOMINATOR * BigInt(MINIMUM_FEE_SCALE);
  return (burnAmount * minimumFee + denominator - 1n) / denominator + fee.forwardFee.high;
}

export function cctpGet(path: string, options: CctpApiOptions): Promise<Response> {
  return apiFetch('CCTP', `${options.baseUrl ?? CCTP_API_URL}${path}`);
}

const BPS_DENOMINATOR = 10_000n;
/** `minimumFee` is fractional, so it is scaled to hundredths of a basis point. */
const MINIMUM_FEE_SCALE = 100;
