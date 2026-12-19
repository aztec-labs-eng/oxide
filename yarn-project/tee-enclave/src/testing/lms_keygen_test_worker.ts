// Test stand-in for lms_keygen_worker.ts. Node runs it straight from TypeScript source, so the
// runtime import needs the explicit .ts extension.
import { parentPort, workerData } from 'node:worker_threads';

// @ts-expect-error Node runs this worker directly from TypeScript source.
import { type LmsKeygenJob, runKeygenJob } from '../lms.ts';

parentPort!.postMessage(runKeygenJob(workerData as LmsKeygenJob));
