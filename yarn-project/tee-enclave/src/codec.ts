import { Fr } from '@aztec/aztec.js/fields';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import { schemas, zodFor } from '@aztec/foundation/schemas';
import { EthAddress } from '@aztec/stdlib/block';

import {
  type ExitFinalizationInput,
  ExitFinalizationInputSchema,
  type ExitFinalizationOutput,
  ExitFinalizationOutputSchema,
  type ForcedExitFinalizationInput,
  ForcedExitFinalizationInputSchema,
  type ForcedExitFinalizationOutput,
  ForcedExitFinalizationOutputSchema,
  type SignTokenOperationOutput,
  SignTokenOperationOutputSchema,
  type TokenOperation,
  TokenOperationSchema,
} from '@oxide/tee/types.js';

import { z } from 'zod';

/** Public keys + raw NSM attestation document returned by `init` and `getAttestation`. */
export interface AttestationData {
  /** COSE_Sign1 attestation document from /dev/nsm. user_data binds the keys + bridge context. */
  attestation: Buffer;
  publicKeyX: Fr;
  publicKeyY: Fr;
  ethAddress: EthAddress;
}

export const AttestationDataSchema = zodFor<AttestationData>()(
  z.object({
    attestation: schemas.Buffer,
    publicKeyX: schemas.Fr,
    publicKeyY: schemas.Fr,
    ethAddress: EthAddress.schema,
  }),
);

export interface SignTokenOperationParams {
  operation: TokenOperation;
  mintBypass: boolean;
}

export const SignTokenOperationParamsSchema = zodFor<SignTokenOperationParams>()(
  z.object({
    operation: TokenOperationSchema,
    mintBypass: z.boolean(),
  }),
);

/**
 * Per-method param + result schemas. The dispatcher on the enclave side re-parses params with
 * the method-specific schema (envelope keeps params as `unknown` so we can route first).
 *
 * Note: there is intentionally no `init` method. The bridge context is hard-coded at EIF build
 * time so it lives inside PCR0 — no operator-supplied configuration changes the measurement.
 */
export const RPC_METHODS = {
  getAttestation: { params: z.undefined(), result: AttestationDataSchema },
  signTokenOperation: {
    params: SignTokenOperationParamsSchema,
    result: SignTokenOperationOutputSchema,
  },
  signExitFinalization: { params: ExitFinalizationInputSchema, result: ExitFinalizationOutputSchema },
  signFrozenExitFinalization: { params: ExitFinalizationInputSchema, result: ExitFinalizationOutputSchema },
  signForcedExitFinalization: {
    params: ForcedExitFinalizationInputSchema,
    result: ForcedExitFinalizationOutputSchema,
  },
} as const;

export type RpcMethod = keyof typeof RPC_METHODS;

// Use output (post-parse) types so callers pass real runtime instances (Fr, EthAddress, ...),
// not the permissive wire-form unions Zod's coercion schemas accept on input.
export type RpcParams<M extends RpcMethod> = z.output<(typeof RPC_METHODS)[M]['params']>;
export type RpcResult<M extends RpcMethod> = z.output<(typeof RPC_METHODS)[M]['result']>;

const RpcRequestEnvelopeSchema = z.object({
  method: z.string(),
  params: z.unknown(),
});

const RpcResponseEnvelopeSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export function encodeRequest<M extends RpcMethod>(method: M, params: RpcParams<M>): string {
  return jsonStringify({ method, params });
}

// Async-parse path: some sub-schemas (e.g. CompleteAddress) hydrate via async transforms,
// so the whole pipeline must use `parseAsync`. The transport layer is already async.
export async function decodeRequest(json: string): Promise<{ method: RpcMethod; params: unknown }> {
  const env = await RpcRequestEnvelopeSchema.parseAsync(JSON.parse(json));
  if (!(env.method in RPC_METHODS)) {
    throw new Error(`Unknown RPC method: ${env.method}`);
  }
  return { method: env.method as RpcMethod, params: env.params };
}

export function encodeOkResponse(result: unknown): string {
  return jsonStringify({ ok: true, result });
}

export function encodeErrorResponse(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return jsonStringify({ ok: false, error: message });
}

export async function decodeResponse<M extends RpcMethod>(method: M, json: string): Promise<RpcResult<M>> {
  const env = await RpcResponseEnvelopeSchema.parseAsync(JSON.parse(json));
  if (!env.ok) {
    throw new Error(`Enclave RPC error (${method}): ${env.error}`);
  }
  return (await RPC_METHODS[method].result.parseAsync(env.result)) as RpcResult<M>;
}

// Re-parse the params blob with the method-specific schema (the request envelope leaves params
// as `unknown` so dispatch can pick the right schema).
export async function parseParams<M extends RpcMethod>(method: M, params: unknown): Promise<RpcParams<M>> {
  return (await RPC_METHODS[method].params.parseAsync(params)) as RpcParams<M>;
}
