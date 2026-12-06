import { readFileSync } from 'node:fs';
import path from 'node:path';

import { noArgs, root } from '../lib/commands.js';

export function checkContractConstants(args: string[]): void {
  noArgs(args, 'check_contract_constants');
  const noir = readFileSync(path.join(root, 'noir-projects/oxide_lib/src/constants.nr'), 'utf8');
  const solidity = readFileSync(path.join(root, 'l1-contracts/src/generated/OxideConstants.gen.sol'), 'utf8');
  const typescript = readFileSync(path.join(root, 'yarn-project/oxide-lib-tee/src/oxide_constants.gen.ts'), 'utf8');
  const noirExpressions = new Map(
    [...noir.matchAll(/pub global (\w+): \w+ = ([^;]+);/g)].map(
      ([, name, expression]) => [name!, expression!.trim()] as const,
    ),
  );
  const tsValues = new Map(
    [...typescript.matchAll(/export const (\w+) = (0x[\da-fA-F]+|[\d_]+)n?;/g)].map(
      ([, name, value]) => [name!, BigInt(value!.replaceAll('_', ''))] as const,
    ),
  );
  const solidityValues = [
    ...solidity.matchAll(/\w+ internal constant (\w+) = (?:bytes32\()?((?:0x[\da-fA-F]+)|(?:[\d_]+))\)?;/g),
  ];

  function noirValue(name: string, seen = new Set<string>()): bigint {
    if (seen.has(name)) throw new Error(`Cyclic Noir constant ${name}`);
    const expression = noirExpressions.get(name);
    if (!expression) throw new Error(`Missing Noir constant ${name}`);
    const literal = expression.replaceAll('_', '');
    if (/^(?:0x[\da-fA-F]+|\d+)$/.test(literal)) return BigInt(literal);
    const addition = expression.match(/^(\w+) \+ (\d+)$/);
    if (addition) return noirValue(addition[1]!, new Set([...seen, name])) + BigInt(addition[2]!);
    if (name === 'PORTAL_CONSTANT_SECRET_HASH' && expression === 'compute_secret_hash([PORTAL_CONSTANT_SECRET])') {
      if (noirValue('PORTAL_CONSTANT_SECRET') !== 0n)
        throw new Error('Review the Portal secret hash derivation after changing the secret');
      return 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250n;
    }
    throw new Error(`Unsupported Noir expression for ${name}: ${expression}`);
  }

  if (solidityValues.length === 0) throw new Error('No Solidity constants found');
  for (const [, name, literal] of solidityValues) {
    const actual = BigInt(literal!.replaceAll('_', ''));
    const expected = noirValue(name!);
    if (actual !== expected) throw new Error(`${name} differs: Solidity ${actual}, Noir ${expected}`);
    if (tsValues.get(name!) !== expected) throw new Error(`${name} differs in the generated TypeScript constants`);
  }
  console.log(`Verified ${solidityValues.length} Solidity constants against Noir and generated TypeScript`);
}
