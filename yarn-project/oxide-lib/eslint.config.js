import { globalIgnores } from 'eslint/config';

import base from '../eslint.config.js';

// src/tee/ is the generated copy of the oxide-lib-tee sources. oxide-lib-tee lints the original.
export default [...base, globalIgnores(['src/tee/**'])];
