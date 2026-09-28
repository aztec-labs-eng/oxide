import { createLogger } from '@aztec/foundation/log';

import {
  CANONICAL_ENTRY_POINT_V08,
  type PackedUserOperation,
  packPaymasterAndData,
  packU128LimbsToBytes32,
} from '@oxide/l1-contracts';

import { type Hex, hexToBigInt, size, slice, toHex } from 'viem';

import { optionalEnv } from './env.js';
import { UpstreamError } from './upstream_error.js';

export type PimlicoConfig = {
  url: string;
  sponsorshipPolicyId?: string;
};

/** Present iff `OXIDE_ACCOUNT_PIMLICO_API_KEY` is set — the boot-time switch between Pimlico and self mode. */
export function loadPimlicoConfig(chainId: number): PimlicoConfig | undefined {
  const apiKey = optionalEnv('OXIDE_ACCOUNT_PIMLICO_API_KEY');
  if (!apiKey) {
    return undefined;
  }
  return {
    url: `https://api.pimlico.io/v2/${chainId}/rpc?apikey=${apiKey}`,
    sponsorshipPolicyId: optionalEnv('OXIDE_ACCOUNT_PIMLICO_SPONSORSHIP_POLICY_ID'),
  };
}

/** The op fields a sponsorship sets; the account signs over all of them. */
export type SponsoredFields = {
  accountGasLimits: Hex;
  preVerificationGas: bigint;
  gasFees: Hex;
  paymasterAndData: Hex;
};

/**
 * Minimal JSON-RPC client for Pimlico's bundler + verifying paymaster. Pimlico speaks the unpacked
 * v0.7/v0.8 UserOperation wire format, so the packed struct is converted at this boundary.
 */
export class PimlicoClient {
  constructor(
    private readonly config: PimlicoConfig,
    private readonly log = createLogger('oxide:account-service:pimlico'),
  ) {}

  /**
   * Prices the op at Pimlico's required gas price, then has their paymaster sponsor it. Returns the gas
   * and paymaster fields the sponsorship fixed; everything else on the op is untouched. Estimation
   * simulates with the op's signature verbatim — the caller supplies a dummy shaped like the signature it
   * will produce, or the estimate comes out low.
   */
  async sponsorUserOperation(op: PackedUserOperation): Promise<SponsoredFields> {
    const price = (await this.rpc('pimlico_getUserOperationGasPrice', [])) as {
      fast: { maxFeePerGas: Hex; maxPriorityFeePerGas: Hex };
    };
    const gasFees = packU128LimbsToBytes32(
      hexToBigInt(price.fast.maxPriorityFeePerGas),
      hexToBigInt(price.fast.maxFeePerGas),
    );
    const priced: PackedUserOperation = { ...op, gasFees };
    const params: unknown[] = [toRpcUserOp(priced), CANONICAL_ENTRY_POINT_V08];
    if (this.config.sponsorshipPolicyId) {
      params.push({ sponsorshipPolicyId: this.config.sponsorshipPolicyId });
    }
    const sponsored = (await this.rpc('pm_sponsorUserOperation', params)) as {
      verificationGasLimit: Hex;
      callGasLimit: Hex;
      preVerificationGas: Hex;
      paymaster: Hex;
      paymasterVerificationGasLimit: Hex;
      paymasterPostOpGasLimit: Hex;
      paymasterData: Hex;
    };
    return {
      gasFees,
      accountGasLimits: packU128LimbsToBytes32(
        hexToBigInt(sponsored.verificationGasLimit),
        hexToBigInt(sponsored.callGasLimit),
      ),
      preVerificationGas: hexToBigInt(sponsored.preVerificationGas),
      paymasterAndData: packPaymasterAndData(
        sponsored.paymaster,
        hexToBigInt(sponsored.paymasterVerificationGasLimit),
        hexToBigInt(sponsored.paymasterPostOpGasLimit),
        sponsored.paymasterData,
      ),
    };
  }

  /** Submits the signed op to Pimlico's bundler. Returns its userOpHash. */
  async sendUserOperation(op: PackedUserOperation): Promise<Hex> {
    const userOpHash = (await this.rpc('eth_sendUserOperation', [toRpcUserOp(op), CANONICAL_ENTRY_POINT_V08])) as Hex;
    this.log.info(`sent UserOp ${userOpHash} for ${op.sender}`);
    return userOpHash;
  }

  /** The op's inclusion receipt, or null while pending. `success` is the op's execution outcome. */
  async getUserOperationReceipt(userOpHash: Hex): Promise<{ txHash: Hex; success: boolean } | null> {
    const result = (await this.rpc('eth_getUserOperationReceipt', [userOpHash])) as {
      success: boolean;
      receipt: { transactionHash: Hex };
    } | null;
    return result && { txHash: result.receipt.transactionHash, success: result.success };
  }

  /** A JSON-RPC error is a refusal; a failed connection, a non-2xx status, or a body that is not JSON is an outage. */
  private async rpc(method: string, params: unknown[]): Promise<unknown> {
    const unavailable = (detail: string, cause?: unknown) =>
      new UpstreamError('unavailable', `pimlico ${method} → ${detail}`, { cause });
    const res = await fetch(this.config.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }).catch(err => {
      throw unavailable((err as Error).message, err);
    });
    if (!res.ok) {
      throw unavailable(`HTTP ${res.status}: ${await res.text().catch(() => '')}`);
    }
    const body = (await res.json().catch(err => {
      throw unavailable('response is not JSON', err);
    })) as { result?: unknown; error?: { code: number; message: string } };
    if (body.error) {
      throw new UpstreamError('rejected', `pimlico ${method} → ${body.error.code}: ${body.error.message}`);
    }
    return body.result;
  }
}

function unpackBytes32ToU128Limbs(packed: Hex): [bigint, bigint] {
  return [hexToBigInt(slice(packed, 0, 16)), hexToBigInt(slice(packed, 16, 32))];
}

/** The unpacked v0.7/v0.8 UserOperation JSON the Pimlico RPC expects. */
function toRpcUserOp(op: PackedUserOperation): Record<string, unknown> {
  const [verificationGasLimit, callGasLimit] = unpackBytes32ToU128Limbs(op.accountGasLimits);
  const [maxPriorityFeePerGas, maxFeePerGas] = unpackBytes32ToU128Limbs(op.gasFees);
  const rpc: Record<string, unknown> = {
    sender: op.sender,
    nonce: toHex(op.nonce),
    callData: op.callData,
    callGasLimit: toHex(callGasLimit),
    verificationGasLimit: toHex(verificationGasLimit),
    preVerificationGas: toHex(op.preVerificationGas),
    maxFeePerGas: toHex(maxFeePerGas),
    maxPriorityFeePerGas: toHex(maxPriorityFeePerGas),
    signature: op.signature,
  };
  if (op.initCode !== '0x') {
    rpc.factory = slice(op.initCode, 0, 20);
    rpc.factoryData = size(op.initCode) > 20 ? slice(op.initCode, 20) : '0x';
  }
  if (op.paymasterAndData !== '0x') {
    const [paymasterVerificationGasLimit, paymasterPostOpGasLimit] = unpackBytes32ToU128Limbs(
      slice(op.paymasterAndData, 20, 52),
    );
    rpc.paymaster = slice(op.paymasterAndData, 0, 20);
    rpc.paymasterVerificationGasLimit = toHex(paymasterVerificationGasLimit);
    rpc.paymasterPostOpGasLimit = toHex(paymasterPostOpGasLimit);
    rpc.paymasterData = size(op.paymasterAndData) > 52 ? slice(op.paymasterAndData, 52) : '0x';
  }
  return rpc;
}
