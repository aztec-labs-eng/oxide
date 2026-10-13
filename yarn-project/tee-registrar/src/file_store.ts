import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';

import type { JobRecord, JobStore } from './registrar.js';

export class FileJobStore implements JobStore {
  constructor(private readonly directory: string) {}

  private filename(instanceId: string, teeAddress: string): string {
    if (!/^i-[0-9a-f]+$/.test(instanceId) || !/^0x[0-9a-fA-F]{40}$/.test(teeAddress)) {
      throw new Error('invalid job identity');
    }
    return path.join(this.directory, `${instanceId}-${teeAddress.toLowerCase()}.json`);
  }

  async load(instanceId: string, teeAddress: string): Promise<JobRecord | undefined> {
    const file = this.filename(instanceId, teeAddress);
    let bytes: string;
    try {
      bytes = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const record = JSON.parse(bytes) as JobRecord;
    if (
      record.schemaVersion !== 1 ||
      record.instanceId !== instanceId ||
      record.teeAddress.toLowerCase() !== teeAddress.toLowerCase()
    ) {
      throw new Error('durable registration job identity mismatch');
    }
    return record;
  }

  async save(record: JobRecord): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file = this.filename(record.instanceId, record.teeAddress);
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    const dir = await open(this.directory, 'r');
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
}
