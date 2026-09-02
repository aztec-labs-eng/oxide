/**
 * A failure that is deterministic for the same inputs: retrying with identical inputs yields the
 * same refusal. Callers should not retry these; they should surface them.
 */
export class PermanentError extends Error {}

/**
 * The proved tx does not match the operation the enclave signed. The wallet re-executes the private
 * calls at send time against freshly synced state, so a note or deposit that arrives for the sender
 * after the simulation can change which notes the tx spends. The published DA would then describe a
 * different tx, and every consumer that re-checks it against the creating tx's effects rejects the
 * created notes forever. Deliberately *not* a {@link PermanentError} — the operation is rebuilt from
 * the new state on a retry.
 */
export class TokenOperationDrifted extends Error {
  constructor(
    readonly signedEffects: string,
    readonly provedEffects: string,
  ) {
    super(
      `Proved tx does not match the enclave-signed operation; refusing to broadcast.\n` +
        `Signed effects:\n${signedEffects}\nProved effects:\n${provedEffects}`,
    );
  }
}

/** Verdicts the fleet router reports in its `x-oxide-router-error` header when it answers instead of
 *  an enclave. `tee-unknown`: nothing in the fleet holds the named identity. `no-tee-routable`: the
 *  fleet has no healthy enclave to hand out. `tee-unreachable`: the named host did not answer. */
export type RouterErrorCode = 'tee-unknown' | 'no-tee-routable' | 'tee-unreachable';

/** An enclave answered and refused. It is deterministic over its input, so the same request refused
 *  once will be refused again — hence a {@link PermanentError}, which retrying layers give up on. */
export class EnclaveRejected extends PermanentError {}

/**
 * The request never reached a working enclave: an HTTP failure, a timeout, a connection error, a
 * router verdict, or an unauthenticated outer reply the host could have forged. Deliberately *not* a
 * {@link PermanentError} — the fleet changes shape as instances register and drain, so the same
 * request may succeed against another enclave moments later.
 */
export class EnclaveUnavailable extends Error {
  readonly status?: number;
  readonly routerCode?: RouterErrorCode;

  constructor(message: string, detail: { status?: number; routerCode?: RouterErrorCode; cause?: unknown } = {}) {
    super(message, { cause: detail.cause });
    this.status = detail.status;
    this.routerCode = detail.routerCode;
  }
}
