#!/usr/bin/env node
import { createCliProgram } from '../main.js';

createCliProgram()
  .parseAsync()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
