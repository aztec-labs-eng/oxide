import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The root of the repository checkout that the deploy runs from. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
