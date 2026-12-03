// Keygen worker for `LmsPrivateKey.generate`. It builds subtrees of the shared LMS tree, then exits.
import { parentPort, workerData } from 'node:worker_threads';

import { type LmsKeygenJob, runKeygenJob } from './lms.js';

parentPort!.postMessage(runKeygenJob(workerData as LmsKeygenJob));
