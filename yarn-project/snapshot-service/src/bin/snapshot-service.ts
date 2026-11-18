#!/usr/bin/env node
import { createCliProgram, redactUrls } from '../main.js';

createCliProgram()
  .parseAsync()
  .catch((err: unknown) => {
    console.error(redactUrls(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
