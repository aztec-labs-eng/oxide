// Starts e2e coverage for the test file when E2E_COVERAGE_DIR is set, as `test:e2e:coverage` does.
import { configureE2ECoverage } from '@oxide/e2e-coverage';

await configureE2ECoverage(new URL('../../e2e-coverage.config.json', import.meta.url));
