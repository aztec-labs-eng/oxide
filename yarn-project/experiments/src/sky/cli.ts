// The Sky operator command.
//
//   yarn workspace @oxide/experiments sky predict --salt-namespace staging/sky-1 ...
//   yarn workspace @oxide/experiments sky label   ... --rpc-url https://...
//   yarn workspace @oxide/experiments sky deploy  ... --rpc-url https://... --private-key 0x...
//
// A Sky deployment is an ordinary managed label whose portal holds sUSDS. This command builds only the contracts
// the pipeline has no shape for and prints the `existing` block that binds four of them into the label; the
// pipeline builds everything else, runs the fleet and publishes the manifest entry.
//
// The order of a Sky release:
//   1. The pipeline's `plan` prints the facts of the deployment environment that the layer needs: the refund
//      verifiers, the registry, the rollup, the cert manager and the nitro validator. An operator who already
//      holds them can give them straight to `predict`.
//   2. `sky predict` reads no chain. It prints every address and salt of the layer.
//   3. `sky deploy` puts every contract of the layer at its predicted address, reads each one back, and prints the
//      four `existing` entries and the notes. A node that already holds code is left alone, so a re-run finishes
//      the layer.
//   4. `sky label` prints the same entries and notes again. It sends nothing, and it can also run before step 3:
//      it then simulates the runtime code of a node that is not on chain yet at its predicted address.
//   5. The operator adds the entries and the notes to a managed label in the desired-environment document. The
//      layer is on chain by then, so every plan of the environment can read the contracts that the label binds.
//   6. One pipeline `apply` builds and binds the rest of the label and starts the fleet.
//   7. `deploy action approve-pcr0` approves the enclave measurement.
//   8. `plan --operation publish` and `publish` write the manifest entry.
//
// One `apply` is enough although the label binds a portal that was built before the pipeline's refund verifiers:
// the portal's constructor stores the three verifier addresses and calls nothing on them, and the verifiers are
// salted by deployment environment alone, so `plan` knows their addresses before they exist. `sky_layer.test.ts`
// deploys the layer against three verifier addresses that hold no code, which is the proof.
import type { EthAddress } from '@aztec/foundation/eth-address';

import { MAINNET_DAI } from '@oxide/l1-contracts/deposit_tokens.js';

import type { Address, Hex } from 'viem';

import { skyLabelFragment, skyLabelNotes } from './deploy/sky_label.js';
import {
  deploySkyLayer,
  predictSkyLayer,
  readSkyLayerCodeHashes,
  readSkyLayerEnvironment,
  skyLayerNotes,
} from './deploy/sky_layer.js';
import type { SkyLayerInputs } from './deploy/sky_layer.js';
import { createL1Client, createL1ReadClient } from './l1_client.js';

const COMMANDS = ['predict', 'deploy', 'label'] as const;
type Command = (typeof COMMANDS)[number];

/** `--name value` and `--name=value`, both accepted. A flag without a value is an error, not a boolean. */
function flag(argv: readonly string[], name: string): string | undefined {
  const prefix = `--${name}`;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === prefix) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`--${name} needs a value.`);
      }
      return value;
    }
    if (argv[i].startsWith(`${prefix}=`)) {
      return argv[i].slice(prefix.length + 1);
    }
  }
  return undefined;
}

function required(argv: readonly string[], name: string, env?: string): string {
  const value = flag(argv, name) ?? (env ? process.env[env] : undefined);
  if (!value) {
    throw new Error(`--${name} is required${env ? ` (or the ${env} environment variable)` : ''}.`);
  }
  return value;
}

function address(value: string, name: string): Address {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`${name} must be a 20-byte hex address, got '${value}'.`);
  }
  return value.toLowerCase() as Address;
}

function requiredAddress(argv: readonly string[], name: string, env?: string): Address {
  return address(required(argv, name, env), `--${name}`);
}

function optionalAddress(argv: readonly string[], name: string, fallback: EthAddress | Address): Address {
  const value = flag(argv, name);
  return value ? address(value, `--${name}`) : (fallback.toString().toLowerCase() as Address);
}

function requiredBigint(argv: readonly string[], name: string): bigint {
  const value = required(argv, name);
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`--${name} must be a decimal integer, got '${value}'.`);
  }
  return BigInt(value);
}

/** Every input of the Sky layer, read from flags. `predict` needs no chain, so nothing here reads one. */
function layerInputs(argv: readonly string[]): SkyLayerInputs {
  return {
    chainId: requiredBigint(argv, 'chain-id'),
    dai: optionalAddress(argv, 'dai', MAINNET_DAI),
    daiPortal: requiredAddress(argv, 'dai-portal'),
    fpcFunder: requiredAddress(argv, 'fpc-funder'),
    rate: requiredBigint(argv, 'rate'),
    globalLimit: requiredBigint(argv, 'global-limit'),
    owner: requiredAddress(argv, 'owner'),
    registry: requiredAddress(argv, 'registry'),
    rollup: requiredAddress(argv, 'rollup'),
    rollupVersion: requiredBigint(argv, 'rollup-version'),
    certManager: requiredAddress(argv, 'cert-manager'),
    nitroValidator: requiredAddress(argv, 'nitro-validator'),
    verifiers: {
      frozenNotes: requiredAddress(argv, 'frozen-notes-verifier'),
      frozenDeposit: requiredAddress(argv, 'frozen-deposit-verifier'),
      unprocessedDeposit: requiredAddress(argv, 'unprocessed-deposit-verifier'),
    },
    priceFeed: requiredAddress(argv, 'price-feed'),
    saltNamespace: required(argv, 'salt-namespace'),
  };
}

/** JSON with the bigints of a snippet already stringified, so `JSON.stringify` never throws on one. */
function print(value: unknown): void {
  console.log(JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? String(item) : item), 2));
}

/** The notes go to stderr, so the fragment on stdout stays a JSON document the operator can pipe. */
function printNotes(notes: readonly string[]): void {
  for (const note of notes) {
    console.error(`note: ${note}`);
  }
}

/** A deploy signed for the wrong chain is a lost key, so the chain the RPC reports must be the one the flags name. */
function checkChain(inputs: SkyLayerInputs, chainId: bigint): void {
  if (inputs.chainId !== chainId) {
    throw new Error(`--chain-id is ${inputs.chainId}, but the RPC reports chain ${chainId}.`);
  }
}

function runPredict(argv: readonly string[]): void {
  const prediction = predictSkyLayer(layerInputs(argv));
  print({ addresses: prediction.addresses, route: prediction.route, salts: prediction.salts });
  printNotes(skyLayerNotes(prediction));
}

/**
 * The `existing` block of the label. It reads the environment but sends nothing, so it can also run before
 * `sky deploy`, to review the block before the layer is on chain.
 */
async function runLabel(argv: readonly string[]): Promise<void> {
  const inputs = layerInputs(argv);
  const { client, chainId } = await createL1ReadClient(required(argv, 'rpc-url', 'L1_RPC_URL'));
  checkChain(inputs, chainId);
  const prediction = predictSkyLayer(inputs);
  const layer = {
    prediction,
    codeHashes: await readSkyLayerCodeHashes(client, prediction),
    environment: await readSkyLayerEnvironment(client, prediction),
  };
  print(skyLabelFragment(layer));
  printNotes([...skyLabelNotes(layer), ...skyLayerNotes(prediction)]);
}

async function runDeploy(argv: readonly string[]): Promise<void> {
  const inputs = layerInputs(argv);
  const { client, chainId } = await createL1Client(
    required(argv, 'rpc-url', 'L1_RPC_URL'),
    required(argv, 'private-key', 'L1_DEPLOYER_PRIVATE_KEY') as Hex,
  );
  checkChain(inputs, chainId);
  const layer = await deploySkyLayer(client, inputs);
  print({ addresses: layer.prediction.addresses, existing: skyLabelFragment(layer).existing });
  printNotes([...skyLayerNotes(layer.prediction), ...skyLabelNotes(layer)]);
}

export function runSkyCli(argv: readonly string[]): Promise<void> {
  const command = argv[0] as Command | undefined;
  if (!command || !COMMANDS.includes(command)) {
    throw new Error(`Usage: sky <${COMMANDS.join('|')}> [flags]`);
  }
  const rest = argv.slice(1);
  switch (command) {
    case 'predict':
      runPredict(rest);
      return Promise.resolve();
    case 'label':
      return runLabel(rest);
    case 'deploy':
      return runDeploy(rest);
  }
}

// `runSkyCli` rejects an unknown command synchronously, so the entry point starts it inside a promise chain.
Promise.resolve()
  .then(() => runSkyCli(process.argv.slice(2)))
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
