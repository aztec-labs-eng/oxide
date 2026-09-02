import type { createLogger } from '@aztec/foundation/log';

import type { Address } from 'viem';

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
    const client = new SQSClient({});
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
