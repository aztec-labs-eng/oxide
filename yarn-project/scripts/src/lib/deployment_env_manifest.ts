import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The `<deployment-env>.v4.json` document: `{ schemaVersion: "4", deployments: [Deployment…] }`, one self-contained
 * entry per portal. Entries are frozen facts: a republish can change provenance, the fleet fields, the endpoints and
 * the relayer identity, never a chain handle; a new deployment appends one entry and changes no other entry;
 * membership means supported. The desired-state deploy is the only writer (`deploy/desired/manifest.ts`).
