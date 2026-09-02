import type { createLogger } from '@aztec/foundation/log';

import type { Address } from 'viem';

/**
 * A queue URL is `https://sqs.<region>.amazonaws.com/<account>/<queue>`. The region is read from it rather than from
 * the environment because the watcher host runs with no AWS_REGION set, and SDK v3 throws "Region is missing" there —
 * which `post` would swallow, silently posting nothing for the life of the process.
 */
const SQS_URL_REGION = /^https:\/\/sqs\.([a-z0-9-]+)\.amazonaws\.com\//;

export function regionFromQueueUrl(queueUrl: string): string | undefined {
  return SQS_URL_REGION.exec(queueUrl)?.[1] ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
}

/**
 * Where a "make this user's interim proofs" job goes. One job names one user; the prover reads the registry itself,
 * so the message carries no proof input a poster could get wrong.
 *
 * `post` never rejects: a job that cannot be queued costs the next resolve a proof, and must never cost this one.
 */
export interface ProofJobQueue {
  post(userAddress: Address): Promise<void>;
}

/** The wire form of a job. Kept minimal so the prover, not the poster, decides what a user needs. */
export type ProofJob = { userAddress: Address };

/** SQS-backed queue. Duplicate deliveries are safe: the slot claim makes a second delivery a no-op. */
export class SqsProofJobQueue implements ProofJobQueue {
  private constructor(
    private readonly send: (body: string) => Promise<unknown>,
    private readonly log: ReturnType<typeof createLogger>,
  ) {}

  /** Loads the SQS client lazily so a process with no queue configured never pulls the SDK in. */
  static async open(queueUrl: string, log: ReturnType<typeof createLogger>): Promise<SqsProofJobQueue> {
    const { SQSClient, SendMessageCommand } = await import('@aws-sdk/client-sqs');
    const region = regionFromQueueUrl(queueUrl);
    // Hard bounds on the call. A gateway resolve has already popped its row by the time it posts, and the watcher
    // poll has a heartbeat gate to make: neither may wait on a hung queue, so one short try and a fast give-up beat
    // the SDK defaults (100 s socket timeout, three attempts).
    const client = new SQSClient({
      ...(region === undefined ? {} : { region }),
      maxAttempts: 2,
      requestHandler: { requestTimeout: 2_000, connectionTimeout: 1_000 },
    });
    return new SqsProofJobQueue(
      body => client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body })),
      log,
    );
  }

  async post(userAddress: Address): Promise<void> {
    const job: ProofJob = { userAddress };
    try {
      await this.send(JSON.stringify(job));
    } catch (err) {
      this.log.error(`could not post a proof job for ${userAddress}: ${(err as Error).message}`);
    }
  }
}

/** In-memory queue for `all` mode and tests: it records jobs and nothing consumes them. */
export class InMemoryProofJobQueue implements ProofJobQueue {
  readonly posted: Address[] = [];

  post(userAddress: Address): Promise<void> {
    this.posted.push(userAddress);
    return Promise.resolve();
  }
}
