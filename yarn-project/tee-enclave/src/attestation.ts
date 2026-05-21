import type { AttestationProvider } from '@oxide/oxide-lib/attestation.js';

import { spawn } from 'node:child_process';

const NSM_ATTEST_BIN = process.env.NSM_ATTEST_BIN ?? '/usr/bin/nsm-attest';

/**
 * Production provider: shells out to the C helper that talks /dev/nsm via ioctl and prints the
 * COSE_Sign1 document on stdout. The helper accepts the user_data hex on stdin.
 *
 * The local-attestation variant (synthetic CA chain) lives in `@oxide/tee-local` so its code +
 * `@oxide/tee-attestation` dep never reach the production EIF.
 */
export class NsmAttestationProvider implements AttestationProvider {
  constructor(private readonly bin: string = NSM_ATTEST_BIN) {}

  attest(userData: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.stderr.on('data', (c: Buffer) => errChunks.push(c));
      proc.on('error', reject);
      proc.on('close', code => {
        if (code !== 0) {
          reject(new Error(`nsm-attest exited ${code}: ${Buffer.concat(errChunks).toString('utf8')}`));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
      // The C helper reads user_data as raw bytes from stdin (not hex).
      proc.stdin.write(userData);
      proc.stdin.end();
    });
  }
}
