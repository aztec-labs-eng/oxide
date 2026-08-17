import { createInterface } from 'node:readline/promises';

import type { Env } from './state.js';

/**
 * Who approves an irreversible act, and where the asking happens.
 *
 * Steps do not ask. A step that reads stdin cannot be driven by anything but a terminal, and it decides policy
 * at the point of action, where the policy is invisible. Entrypoints ask, once, and hand the decision down.
 *
 * The rule is per environment: a disposable env approves itself, and the one that holds real value does not.
 */
export type Approval = 'auto' | 'human';

export function approvalFor(env: Env): Approval {
  return env === 'prod' ? 'human' : 'auto';
}

/**
 * Ask, and fail closed. Both callers used to skip the gate outright when stdin was not a terminal — so piping
 * an `oxide` command through `tee` broadcast without a confirmation rather than failing to ask for one.
 */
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

/**
 * The decision an entrypoint makes before it calls anything. `--yes` is the operator taking responsibility in
 * place of the prompt; on an env that approves itself there is nothing to take.
 */
export async function approve(env: Env, opts: { yes?: boolean; question: string; phrase: string }): Promise<void> {
  if (opts.yes || approvalFor(env) === 'auto') {
    return;
  }
  await confirmPhrase(opts.question, opts.phrase);
}
