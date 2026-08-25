import { StringDecoder } from 'node:string_decoder';

export interface LineWriter {
  write(chunk: Buffer): void;
  end(): void;
}

/** Prefix complete child-output lines as they arrive. A final partial line is flushed on end. */
export function prefixedLineWriter(
  prefix: string,
  output: (text: string) => void = text => process.stderr.write(text),
): LineWriter {
  const decoder = new StringDecoder('utf8');
  let pending = '';

  const drain = (final: boolean): void => {
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      output(`${prefix}${line}\n`);
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
    }
    if (final && pending) {
      output(`${prefix}${pending.replace(/\r$/, '')}\n`);
      pending = '';
    }
  };

  return {
    write(chunk: Buffer): void {
      pending += decoder.write(chunk);
      drain(false);
    },
    end(): void {
      pending += decoder.end();
      drain(true);
    },
  };
}

export async function walkWaves<T>(
  waves: readonly (readonly T[])[],
  beforeWave: (wave: readonly T[], done: number) => Promise<void>,
  runWave: (wave: readonly T[], done: number) => Promise<void>,
): Promise<void> {
  let done = 0;
  for (const wave of waves) {
    await beforeWave(wave, done);
    await runWave(wave, done);
    done += wave.length;
  }
}
