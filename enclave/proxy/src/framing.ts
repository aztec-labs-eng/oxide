// Length-prefixed framing for the enclave RPC wire. Wire: [4-byte BE length][JSON payload].
// Standalone copy of yarn-project/tee-enclave/src/framing.ts so this proxy package has zero
// runtime dependencies and can be rsynced/scp'd to the operator host as a self-contained tree.

const MAX_MESSAGE_SIZE = 16 * 1024 * 1024;

export function frame(payload: Buffer | string): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  if (body.length > MAX_MESSAGE_SIZE) {
    throw new Error(`message too large: ${body.length} > ${MAX_MESSAGE_SIZE}`);
  }
  const out = Buffer.alloc(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

/** Streaming reader that accumulates chunks and yields complete framed payloads. */
export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const out: Buffer[] = [];
    while (this.buffer.length >= 4) {
      const len = this.buffer.readUInt32BE(0);
      if (len > MAX_MESSAGE_SIZE) {
        throw new Error(`message too large: ${len} > ${MAX_MESSAGE_SIZE}`);
      }
      if (this.buffer.length < 4 + len) {
        break;
      }
      out.push(this.buffer.subarray(4, 4 + len));
      this.buffer = this.buffer.subarray(4 + len);
    }
    return out;
  }
}
