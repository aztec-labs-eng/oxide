import { describe, expect, it } from '@jest/globals';

import { InMemoryProofJobQueue, regionFromQueueUrl } from './proof_job_queue.js';

describe('regionFromQueueUrl', () => {
  it('reads the region out of a queue URL, so a host with no AWS_REGION still posts', () => {
    expect(
      regionFromQueueUrl('https://sqs.us-east-1.amazonaws.com/1234567890/oxide-resolver-gateway-dev-proof-jobs'),
    ).toBe('us-east-1');
    expect(regionFromQueueUrl('https://sqs.eu-west-2.amazonaws.com/1/q')).toBe('eu-west-2');
  });

  it('falls back to the environment for any other shape', () => {
    const before = process.env.AWS_REGION;
    process.env.AWS_REGION = 'us-west-2';
    try {
      expect(regionFromQueueUrl('http://localhost:4566/000000000000/q')).toBe('us-west-2');
    } finally {
      if (before === undefined) {
        delete process.env.AWS_REGION;
      } else {
        process.env.AWS_REGION = before;
      }
    }
  });
});

describe('InMemoryProofJobQueue', () => {
  it('records what was posted', async () => {
    const queue = new InMemoryProofJobQueue();
    await queue.post('0x00000000000000000000000000000000000000dd');
    expect(queue.posted).toEqual(['0x00000000000000000000000000000000000000dd']);
  });
});
