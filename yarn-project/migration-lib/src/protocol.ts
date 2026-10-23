// The wire protocol between the migration host (the destination side) and a source runner (the old code of one source
// deployment).
//
// The two sides run different Aztec versions in different processes. Every value that crosses here must be one that
// crosses in production: L1 state, chain data, calldata and addresses that a manifest publishes. Secrets that
// production never gives a client (enclave keys, for example) never cross.
//
// One message is one line of JSON. The host writes requests to the runner's stdin. The runner writes responses to
// file descriptor 3, so its logs on stdout and stderr never mix with the protocol. Both sides parse every message with
// the schemas below and reject an unknown version or method. Params reject an unknown field. Results drop one, so a
// newer runner can add a result field that an older host does not read.
//
// Versions: the source entry names the protocol version of its runner. The host sends every request in that version,
// and the runner answers each request in the version of the request.
import { z } from 'zod';

/** The protocol versions that this copy of the library speaks. A version leaves this list only with its last source. */
export const SUPPORTED_PROTOCOL_VERSIONS = [1, 2] as const;
export type ProtocolVersion = (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];

/** The highest protocol version that this copy of the library speaks. */
export const PROTOCOL_VERSION = 2;

/** The longest message line that either side accepts. A refund calldata with its proof is about 20 KiB. */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/** The file descriptor on which a runner writes its responses. */
export const RESPONSE_FD = 3;

/** The kinds of migration. An inter-rollup source runs on an older Aztec rollup and its portal freezes. */
export const MIGRATION_KINDS = ['inter-rollup', 'intra-rollup'] as const;
export type MigrationKind = (typeof MIGRATION_KINDS)[number];

/**
 * The recovery flows that move funds out of a source deployment. A `withdrawal` is one that the user initiated before
 * the freeze and that nobody finalized: a third party finalizes it to the recipient that the initiation committed to.
 */
export const RECOVERY_KINDS = ['frozen-notes', 'frozen-deposit', 'unprocessed-deposit', 'withdrawal'] as const;
export type RecoveryKind = (typeof RECOVERY_KINDS)[number];

export const l1Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'expected a 20-byte 0x-prefixed L1 address');
export const bytes32 = z.string().regex(/^0x[0-9a-f]{64}$/, 'expected 32 bytes as 0x-prefixed lowercase hex');
export const hexData = z
  .string()
  .max(MAX_MESSAGE_BYTES)
  .regex(/^0x([0-9a-f]{2})*$/, 'expected 0x-prefixed lowercase hex bytes');
export const uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/, 'expected an unsigned integer as a decimal string');
export const commit = z.string().regex(/^[0-9a-f]{40}$/, 'expected a full 40-character git commit hash');
export const label = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/, 'expected a lowercase label');

/**
 * Where the runner reads the frozen chain after the freeze. `live-node`: from the source node, which keeps running, as
 * production does right after a cutover. `snapshot`: from a snapshot of the frozen chain, after the node stops.
 */
export const READ_PATHS = ['live-node', 'snapshot'] as const;
export type ReadPath = (typeof READ_PATHS)[number];

const recoveryKind = z.enum(RECOVERY_KINDS);

const portalEntry = z.object({
  label,
  portal: l1Address,
  underlying: l1Address,
  l2Token: bytes32,
  /** The executor that a refund or a withdrawal of this portal pays out through. A wallet names it in its calls. */
  plainWithdrawalExecutor: l1Address.optional(),
});

const point = z.strictObject({ x: bytes32, y: bytes32 });

/** The public keys of a TEE signer: its secp256k1 signing key and its P-256 encryption key. */
const teePublicKeys = z.strictObject({ publicKey: point, encryptionPublicKey: point });

/** A portal that `start` deploys, and what the host supplies for it. */
const portalSpec = z.strictObject({
  label,
  /**
   * An existing L1 token to use as the underlying in place of a new test token. The token's `owner()` must be able to
   * add a minter, as with Aztec's `TestERC20`. The runner impersonates that owner on anvil and adds its own L1 account
   * as a minter.
   */
  underlying: l1Address.optional(),
  /**
   * The public keys of TEE signers that the host holds. The runner registers each one on the portal beside its own
   * signer, with an attestation from its test cert chain. A host signer can then sign the refunds of an outside owner.
   */
  teeSigners: z.array(teePublicKeys).min(1).max(4).optional(),
});

const operation = z.object({
  target: l1Address,
  payoutToken: l1Address,
  calldata: hexData,
});

/** The schemas of protocol version 1, by method. */
export const PROTOCOL_V1 = {
  /**
   * The runner answers with the commit and toolchain it was built from and what it can do. `protocol` is the version of
   * the exchange.
   */
  hello: {
    params: z.strictObject({}),
    result: z.object({
      protocol: z.literal(1),
      oxideCommit: commit,
      aztecVersion: z.string().min(1).max(64),
      migrationKinds: z.array(z.enum(MIGRATION_KINDS)).max(4),
      recoveryKinds: z.array(recoveryKind).max(16),
      /** How many frozen notes one refund proof of this release holds. */
      maxNotesPerRefund: z.number().int().positive().max(1024),
      readPaths: z.array(z.enum(READ_PATHS)).min(1).max(4),
    }),
  },
  /**
   * Boots the source rollup on the host's L1 and deploys the source deployment with the named portals. The result is
   * what the source's manifest entry publishes, and the JSON-RPC URL of the source node. The runner serves that URL
   * until the node stops.
   */
  start: {
    params: z.strictObject({
      l1RpcUrl: z.url({ protocol: /^https?$/ }),
      l1ChainId: uint,
      portals: z.array(portalSpec).min(1).max(8),
    }),
    result: z.object({
      rollupVersion: uint,
      rollup: l1Address,
      registry: l1Address,
      portals: z.array(portalEntry).min(1).max(8),
      nodeUrl: z.url({ protocol: /^https?$/ }).optional(),
    }),
  },
  /**
   * Gives each scenario's owner funds in the state that its recovery flow recovers from. A frozen-notes scenario gives
   * its owner settled notes, more than one proof can hold if the host asks. A withdrawal scenario initiates a
   * withdrawal of the funds to `recipient` with `relayerTip` for whoever finalizes it, and nobody finalizes it before
   * the freeze.
   *
   * A scenario that names an `owner` gives the funds to that Aztec address, which the runner holds no keys for. Its
   * owner finds and recovers the funds with its own wallet, so the runner does not discover or recover them. A
   * withdrawal scenario cannot name an owner: only its owner can initiate a withdrawal of the funds.
   */
  seed: {
    params: z.strictObject({
      scenarios: z
        .array(
          z.discriminatedUnion('recovery', [
            z.strictObject({
              id: label,
              portal: label,
              recovery: z.literal('frozen-notes'),
              amount: uint,
              /** The owner receives `amount` as this many notes, in as many transfers. */
              notes: z.number().int().min(1).max(64),
              owner: bytes32.optional(),
            }),
            z.strictObject({
              id: label,
              portal: label,
              recovery: z.enum(['frozen-deposit', 'unprocessed-deposit']),
              amount: uint,
              owner: bytes32.optional(),
            }),
            z.strictObject({
              id: label,
              portal: label,
              recovery: z.literal('withdrawal'),
              amount: uint,
              recipient: l1Address,
              relayerTip: uint,
            }),
          ]),
        )
        .min(1)
        .max(32),
    }),
    result: z.object({
      scenarios: z
        .array(
          z.object({
            id: label,
            owner: bytes32,
            /** For a frozen-notes scenario: the Aztec address that sent the notes. A wallet registers it to find them. */
            sender: bytes32.optional(),
          }),
        )
        .max(32),
    }),
  },
  /** Freezes the portal from an L1 account that is not its owner. It succeeds only after the canonical rollup changes. */
  freeze: {
    params: z.strictObject({ portal: label }),
    result: z.object({
      frozenBy: l1Address,
      txHash: bytes32,
      checkpointNumber: uint,
      archiveRoot: bytes32,
    }),
  },
  /**
   * Finds each owner's frozen notes with the source's own wallet while the source node runs, and prepares every later
   * read of the frozen chain from `readFrom`. With `live-node`, the node keeps running and answers every later read.
   * With `snapshot`, the runner captures a snapshot of the frozen chain, stops the node, verifies the snapshot, and
   * serves it. Either way, the frozen chain must hold the archive that every frozen portal stored at the freeze.
   * `frozenChain.url` is where a wallet reads the frozen chain: the node JSON-RPC URL with `live-node`, and the
   * snapshot server URL with `snapshot`. The runner does not discover the notes of an outside owner.
   */
  capture: {
    params: z.strictObject({ readFrom: z.enum(READ_PATHS) }),
    result: z.object({
      frozenChain: z.object({
        archiveRoot: bytes32,
        checkpointNumber: uint,
        url: z.url({ protocol: /^https?$/ }).optional(),
      }),
      discovered: z.array(z.object({ id: label, noteCount: z.number().int().nonnegative(), amount: uint })),
    }),
  },
  /**
   * Lists every withdrawal that the frozen chain holds for the source portals, read as `capture` set up, and whether
   * L1 already finalized it (`settled`). A withdrawal that is not finalized is one that a third party can still
   * finalize.
   */
  detectWithdrawals: {
    params: z.strictObject({}),
    result: z.object({
      withdrawals: z
        .array(
          z.object({
            portal: label,
            txHash: bytes32,
            amount: uint,
            recipient: l1Address,
            relayerTip: uint,
            settled: z.boolean(),
          }),
        )
        .max(1024),
    }),
  },
  /**
   * Builds the L1 operations that recover one scenario's funds to `recipient`: one for each proof, when the funds need
   * more than one. Each operation pays `relayerTip` to `tipRecipient`. For a withdrawal, `recipient` and
   * `relayerTip` must be what the initiation committed to. The runner proves with real proofs and reports what it
   * encoded, so the host can check that both sides agree on the destination. The runner refuses a scenario that
   * names an outside owner.
   */
  buildRecovery: {
    params: z.strictObject({ id: label, recipient: l1Address, relayerTip: uint, tipRecipient: l1Address }),
    result: z.object({
      operations: z.array(operation).min(1).max(16),
      recovery: recoveryKind,
      amount: uint,
      recipient: l1Address,
      relayerTip: uint,
      tipRecipient: l1Address,
    }),
  },
  /** Stops every process and server of the runner. The runner then exits with code 0. */
  shutdown: {
    params: z.strictObject({}),
    result: z.object({}),
  },
} as const;

/** An executor and the user payload that a refund commits to, in place of the plain withdrawal executor. */
const executorCall = z.strictObject({
  executor: l1Address,
  userPayload: hexData.max(2 + 2 * 4096),
});

/**
 * The schemas of protocol version 2, by method. Version 2 lets the host choose the executor of a refund, for example
 * the destination's `MigrationExecutor`. Every other method is the same as in version 1.
 */
export const PROTOCOL_V2 = {
  ...PROTOCOL_V1,
  /** As in version 1. `protocol` is 2. */
  hello: {
    params: PROTOCOL_V1.hello.params,
    result: PROTOCOL_V1.hello.result.extend({ protocol: z.literal(2) }),
  },
  /**
   * As in version 1, with one more way to name the executor. Without `executorCall`, the runner pays out through the
   * portal's plain withdrawal executor to `recipient`, with `relayerTip`, as in version 1. With `executorCall`, the
   * runner builds the refund with that executor and user payload, and the params must not name `recipient` or
   * `relayerTip`: the user payload holds what the executor pays. Either way, the relayer payload is the runner's: it
   * names `tipRecipient`. A withdrawal cannot take an `executorCall`, because its initiation committed to its executor.
   *
   * The result reports the executor and the user payload that the proofs commit to, so the host can check them. It
   * reports `recipient` and `relayerTip` only when the recovery goes through the plain withdrawal executor.
   */
  buildRecovery: {
    params: z
      .strictObject({
        id: label,
        recipient: l1Address.optional(),
        relayerTip: uint.optional(),
        tipRecipient: l1Address,
        executorCall: executorCall.optional(),
      })
      .refine(
        p =>
          p.executorCall === undefined
            ? p.recipient !== undefined && p.relayerTip !== undefined
            : p.recipient === undefined && p.relayerTip === undefined,
        'expected either recipient and relayerTip, or executorCall',
      ),
    result: z.object({
      operations: z.array(operation).min(1).max(16),
      recovery: recoveryKind,
      amount: uint,
      executor: l1Address,
      userPayload: hexData,
      tipRecipient: l1Address,
      recipient: l1Address.optional(),
      relayerTip: uint.optional(),
    }),
  },
} as const;

export type ProtocolV1 = typeof PROTOCOL_V1;
export type ProtocolV2 = typeof PROTOCOL_V2;
export type MethodName = keyof ProtocolV2;
/** The params of `method` in any version. The params of version 1 are also params of version 2. */
export type Params<M extends MethodName> = z.infer<ProtocolV2[M]['params']>;
/** The result of `method` in any version. Read a field that only a later version has with `in`. */
export type Result<M extends MethodName> = z.infer<ProtocolV1[M]['result']> | z.infer<ProtocolV2[M]['result']>;

/** The schema table of each version that this copy of the library speaks. */
export const PROTOCOLS: Record<ProtocolVersion, ProtocolV1 | ProtocolV2> = { 1: PROTOCOL_V1, 2: PROTOCOL_V2 };

export const METHOD_NAMES = Object.keys(PROTOCOL_V2) as MethodName[];

const requestEnvelope = z.strictObject({
  protocol: z.number().int(),
  id: z.number().int().nonnegative(),
  method: z.string().max(64),
  params: z.unknown(),
});

const responseEnvelope = z.discriminatedUnion('ok', [
  z.strictObject({
    protocol: z.number().int(),
    id: z.number().int().nonnegative(),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.strictObject({
    protocol: z.number().int(),
    id: z.number().int().nonnegative(),
    ok: z.literal(false),
    error: z.strictObject({ message: z.string().max(64 * 1024) }),
  }),
]);

export interface Request<M extends MethodName = MethodName> {
  protocol: ProtocolVersion;
  id: number;
  method: M;
  params: Params<M>;
}

export type Response =
  | { protocol: number; id: number; ok: true; result: unknown }
  | { protocol: number; id: number; ok: false; error: { message: string } };

/** A message that one side of the protocol cannot accept. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

function isMethodName(name: string): name is MethodName {
  return Object.hasOwn(PROTOCOL_V2, name);
}

export function isSupportedVersion(protocol: number): protocol is ProtocolVersion {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly number[]).includes(protocol);
}

function parseJsonLine(line: string, what: string): unknown {
  if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
    throw new ProtocolError(`${what} is longer than ${MAX_MESSAGE_BYTES} bytes`);
  }
  try {
    return JSON.parse(line);
  } catch {
    throw new ProtocolError(`${what} is not JSON: ${line.slice(0, 200)}`);
  }
}

function describeIssues(error: z.ZodError): string {
  return error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
}

function checkVersion(protocol: number, what: string): ProtocolVersion {
  if (!isSupportedVersion(protocol)) {
    throw new ProtocolError(
      `${what} uses protocol ${protocol}, but this side speaks protocol ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`,
    );
  }
  return protocol;
}

/** The schemas of `method` in `protocol`. */
function schemaOf<M extends MethodName>(protocol: ProtocolVersion, method: M) {
  return PROTOCOLS[protocol][method] as { params: z.ZodType; result: z.ZodType };
}

/** Parses and checks one request line, as the runner receives it. */
export function parseRequest(line: string): Request {
  const envelope = requestEnvelope.safeParse(parseJsonLine(line, 'The request'));
  if (!envelope.success) {
    throw new ProtocolError(`The request envelope is malformed: ${describeIssues(envelope.error)}`);
  }
  const { id, method, params } = envelope.data;
  const protocol = checkVersion(envelope.data.protocol, `Request ${id}`);
  if (!isMethodName(method)) {
    throw new ProtocolError(`Request ${id} names the unknown method "${method}"`);
  }
  const parsed = schemaOf(protocol, method).params.safeParse(params);
  if (!parsed.success) {
    throw new ProtocolError(`The params of ${method} request ${id} are malformed: ${describeIssues(parsed.error)}`);
  }
  return { protocol, id, method, params: parsed.data } as Request;
}

/** Parses and checks one response line, as the host receives it. Only the envelope is checked here. */
export function parseResponse(line: string): Response {
  const envelope = responseEnvelope.safeParse(parseJsonLine(line, 'The response'));
  if (!envelope.success) {
    throw new ProtocolError(`The response envelope is malformed: ${describeIssues(envelope.error)}`);
  }
  checkVersion(envelope.data.protocol, `Response ${envelope.data.id}`);
  return envelope.data;
}

/**
 * Checks the result of a response to `method` in `protocol`. Both sides call it: the runner before it sends, the host
 * on receipt.
 */
export function parseResult<M extends MethodName>(protocol: ProtocolVersion, method: M, result: unknown): Result<M> {
  const parsed = schemaOf(protocol, method).result.safeParse(result);
  if (!parsed.success) {
    throw new ProtocolError(`The result of ${method} is malformed: ${describeIssues(parsed.error)}`);
  }
  return parsed.data as Result<M>;
}

/** Checks the params of a request to `method` in `protocol` before the host sends it. */
export function parseParams<M extends MethodName>(protocol: ProtocolVersion, method: M, params: unknown): Params<M> {
  const parsed = schemaOf(protocol, method).params.safeParse(params);
  if (!parsed.success) {
    throw new ProtocolError(`The params of ${method} are malformed: ${describeIssues(parsed.error)}`);
  }
  return parsed.data as Params<M>;
}

export function encodeRequest<M extends MethodName>(
  protocol: ProtocolVersion,
  id: number,
  method: M,
  params: Params<M>,
): string {
  return JSON.stringify({ protocol, id, method, params });
}

export function encodeResult(protocol: ProtocolVersion, id: number, result: unknown): string {
  return JSON.stringify({ protocol, id, ok: true, result });
}

export function encodeError(protocol: ProtocolVersion, id: number, message: string): string {
  return JSON.stringify({ protocol, id, ok: false, error: { message: message.slice(0, 64 * 1024) } });
}
