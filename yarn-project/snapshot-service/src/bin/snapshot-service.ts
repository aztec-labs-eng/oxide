#!/usr/bin/env node
import { createCliProgram } from '../main.js';
import { redactUrls } from '../redact_urls.js';

createCliProgram()
  .parseAsync()
  .catch((err: unknown) => {
    console.error(redactUrls(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
