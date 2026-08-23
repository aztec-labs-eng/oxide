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
