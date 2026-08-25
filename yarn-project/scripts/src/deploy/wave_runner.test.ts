import { describe, expect, it } from '@jest/globals';

import { prefixedLineWriter, walkWaves } from './wave_runner.js';

describe('prefixedLineWriter', () => {
  it('streams complete lines and flushes a final partial line across chunk boundaries', () => {
    const output: string[] = [];
    const writer = prefixedLineWriter('[resolver] ', text => output.push(text));

    writer.write(Buffer.from('first\npar'));
    writer.write(Buffer.from('tial\r\nlast'));
    expect(output.join('')).toBe('[resolver] first\n[resolver] partial\n');

    writer.end();
    expect(output.join('')).toBe('[resolver] first\n[resolver] partial\n[resolver] last\n');
  });
});

describe('walkWaves', () => {
  it('checks each wave after its dependencies have run and before its own nodes run', async () => {
    const events: string[] = [];

    await walkWaves(
      [['producer'], ['consumer-a', 'consumer-b']],
      (wave, done) => {
        events.push(`check:${done}:${wave.join('+')}`);
        return Promise.resolve();
      },
      (wave, done) => {
        events.push(`run:${done}:${wave.join('+')}`);
        return Promise.resolve();
      },
    );

    expect(events).toEqual([
      'check:0:producer',
      'run:0:producer',
      'check:1:consumer-a+consumer-b',
      'run:1:consumer-a+consumer-b',
    ]);
  });

  it('does not run a wave whose preflight fails', async () => {
    const ran: string[] = [];

    await expect(
      walkWaves(
        [['producer'], ['consumer']],
        wave => {
          if (wave[0] === 'consumer') {
            return Promise.reject(new Error('missing producer output'));
          }
          return Promise.resolve();
        },
        wave => {
          ran.push(...wave);
          return Promise.resolve();
        },
      ),
    ).rejects.toThrow('missing producer output');
    expect(ran).toEqual(['producer']);
  });
});
