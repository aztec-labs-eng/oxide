import { fetchWithTimeout } from '../utils.js';

export const CCTP_API_URL = 'https://iris-api.circle.com';
export const CCTP_ETHEREUM_DOMAIN = 0;

export type CctpApiOptions = {
  baseUrl?: string;
};

/** An entry of `GET /v2/burn/USDC/fees`. */
export type CctpFee = {
  finalityThreshold: number;
  /** Basis points. Can be fractional. */
  minimumFee: number;
  /** Absent where Circle does not forward. */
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
    throw new Error(`CCTP fees returned ${response.status}`);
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

/** The protocol fee, rounded up, plus the high forwarding fee. */
export function cctpMaxFee(fee: CctpFee, burnAmount: bigint): bigint {
  if (!fee.forwardFee) {
    throw new Error(`CCTP fees have no forwardFee at finality ${fee.finalityThreshold}`);
  }
  const minimumFee = BigInt(Math.ceil(Number((fee.minimumFee * MINIMUM_FEE_SCALE).toFixed(6))));
  const denominator = BPS_DENOMINATOR * BigInt(MINIMUM_FEE_SCALE);
  return (burnAmount * minimumFee + denominator - 1n) / denominator + fee.forwardFee.high;
}

export function cctpGet(path: string, options: CctpApiOptions): Promise<Response> {
  return fetchWithTimeout(`${options.baseUrl ?? CCTP_API_URL}${path}`);
}

const BPS_DENOMINATOR = 10_000n;
/** Hundredths of a basis point, since `minimumFee` is fractional. */
const MINIMUM_FEE_SCALE = 100;
