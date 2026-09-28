// The jest test environment of `test:e2e:coverage`: the Aztec environment, plus the e2e coverage flush after the last
// hook of each test file.
import { withE2ECoverage } from '@oxide/e2e-coverage/jest-environment';

import AztecEnvironment from '../node_modules/@aztec/foundation/src/jest/env.mjs';

export default withE2ECoverage(AztecEnvironment);
