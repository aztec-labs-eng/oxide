import { createInterface } from 'node:readline/promises';

import type { Env } from './state.js';

export type Approval = 'auto' | 'human';

export function approvalFor(env: Env): Approval {
  return env === 'prod' ? 'human' : 'auto';
}

export async function confirmPhrase(question: string, phrase: string): Promise<void> {
  if (!process.stdin.isTTY) {
    throw new Error(`${question}\nThis needs a terminal, or --yes from someone who has decided.`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const reply = await rl.question(`${question} Type '${phrase}' to proceed: `);
    if (reply !== phrase) {
      throw new Error(`aborted (got '${reply}').`);
    }
  } finally {
    rl.close();
  }
}

export async function approve(env: Env, opts: { yes?: boolean; question: string; phrase: string }): Promise<void> {
  if (opts.yes || approvalFor(env) === 'auto') {
    return;
  }
  await confirmPhrase(opts.question, opts.phrase);
}
