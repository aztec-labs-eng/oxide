import { Point } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/stdlib/block';

import {
  type BridgeContext,
  type ExitFinalizationInput,
  type ExitFinalizationOutput,
  type ForcedExitFinalizationInput,
  type ForcedExitFinalizationOutput,
  type SignTokenOperationOutput,
  type TeeSigner,
  type TokenOperation,
} from '@oxide/tee/types.js';

import * as net from 'node:net';

import {
  type AttestationData,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  decodeResponse,
  encodeRequest,
} from './codec.js';
import { FrameReader, frame } from './framing.js';

/**
 * Opens a single socket per RPC round-trip. Implementations: VsockTransport (production),
 * UnixSocketTransport (tests + dev).
 */
export interface RemoteTeeSignerTransport {
  connect(): Promise<net.Socket>;
}

export class VsockTransport implements RemoteTeeSignerTransport {
  constructor(
    private readonly cid: number,
    private readonly port: number,
  ) {}

  connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: `vm(${this.cid})`, port: this.port } as net.NetConnectOpts, () =>
        resolve(sock),
      );
      sock.once('error', err => reject(err));
    });
  }
}

/**
 * For local-dev and tests: enclave runs as a normal Node process listening on TCP (loopback
 * with a fixed port for `start:local`, port 0 for self-contained tests).
 * Same wire format as `VsockTransport` — production swaps the transport, not the protocol.
 */
export class TcpTransport implements RemoteTeeSignerTransport {
  constructor(
    private readonly host: string,
    private readonly port: number,
  ) {}

  connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port }, () => resolve(sock));
      sock.once('error', err => reject(err));
    });
  }
}

/**
 * `TeeSigner` that proxies every signing call to an enclave over a framed JSON RPC.
 * Keys never leave the enclave; this object holds only the public key + eth address it
 * fetched at `init`/`getAttestation` time.
 */
export class RemoteTeeSigner implements TeeSigner {
  private cachedAttestation?: AttestationData;
  private readonly timeoutMs: number;

  constructor(
    private readonly transport: RemoteTeeSignerTransport,
    { timeoutMs = 60_000 }: { timeoutMs?: number } = {},
  ) {
    this.timeoutMs = timeoutMs;
  }

  /**
   * Fetch the boot attestation. The enclave generated keys + the attestation document at boot
   * (against the bridge context baked into PCR0); this just retrieves them. Must be called once
   * before reading `publicKey` / `ethAddress`.
   */
  async getAttestation(): Promise<AttestationData> {
    const result = await this.call('getAttestation', undefined);
    this.cachedAttestation = result;
    return result;
  }

  get publicKey(): Point {
    const a = this.requireAttestation();
    return new Point(a.publicKeyX, a.publicKeyY, false);
  }

  get ethAddress(): EthAddress {
    return this.requireAttestation().ethAddress;
  }

  withBridgeContext(_bridgeContext: BridgeContext): TeeSigner {
    throw new Error(
      'RemoteTeeSigner.withBridgeContext is unsupported: the enclave is pinned to a single bridge at boot. Run a separate enclave instance for each bridge.',
    );
  }

  signTokenOperation(operation: TokenOperation, mintBypass: boolean): Promise<SignTokenOperationOutput> {
    return this.call('signTokenOperation', { operation, mintBypass });
  }

  signExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput> {
    return this.call('signExitFinalization', input);
  }

  signFrozenExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput> {
    return this.call('signFrozenExitFinalization', input);
  }

  signForcedExitFinalization(input: ForcedExitFinalizationInput): Promise<ForcedExitFinalizationOutput> {
    return this.call('signForcedExitFinalization', input);
  }

  private requireAttestation(): AttestationData {
    if (!this.cachedAttestation) {
      throw new Error('RemoteTeeSigner: call init() or getAttestation() before reading publicKey/ethAddress');
    }
    return this.cachedAttestation;
  }

  private async call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    const respJson = await this.roundTrip(encodeRequest(method, params));
    return await decodeResponse(method, respJson);
  }

  private async roundTrip(reqJson: string): Promise<string> {
    const sock = await this.transport.connect();
    return new Promise<string>((resolve, reject) => {
      const reader = new FrameReader();
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Enclave RPC timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      sock.on('data', (chunk: Buffer) => {
        try {
          const messages = reader.push(chunk);
          if (messages.length > 0) {
            clearTimeout(timer);
            sock.destroy();
            resolve(messages[0].toString('utf8'));
          }
        } catch (err) {
          clearTimeout(timer);
          sock.destroy();
          reject(err);
        }
      });
      sock.once('error', err => {
        clearTimeout(timer);
        reject(err);
      });
      sock.once('close', () => {
        clearTimeout(timer);
      });
      sock.write(frame(reqJson));
    });
  }
}
