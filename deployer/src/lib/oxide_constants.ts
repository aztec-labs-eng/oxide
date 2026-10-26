import { readFileSync } from 'node:fs';
import path from 'node:path';

import { requireValue, root } from './commands.js';

// The deployer does not depend on the yarn-project packages. It reads the protocol constants from the generated
// TypeScript file instead; check_contract_constants keeps that file in step with Noir and Solidity.
const constantsFile = path.join(root, 'yarn-project/oxide-lib-tee/src/oxide_constants.gen.ts');

let constants: Map<string, bigint> | undefined;

// The value of one generated Oxide protocol constant.
export function oxideConstant(name: string): bigint {
  constants ??= new Map(
    [...readFileSync(constantsFile, 'utf8').matchAll(/export const (\w+) = (0x[\da-fA-F]+|[\d_]+)n?;/g)].map(
      ([, constant, value]) => [constant!, BigInt(value!.replaceAll('_', ''))] as const,
    ),
  );
  const value = constants.get(name);
  requireValue(value !== undefined, `${constantsFile} has no constant ${name}`);
  return value;
}

// A generated constant that must fit in a JavaScript number, such as a domain separator or a delay.
export function oxideNumberConstant(name: string): number {
  const value = oxideConstant(name);
  requireValue(value <= BigInt(Number.MAX_SAFE_INTEGER), `${name} does not fit in a number`);
  return Number(value);
}
