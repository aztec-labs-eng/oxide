import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';

import {
  OxideTestERC20Abi,
  OxideTestERC20Bytecode,
  createDeploymentRecorder,
  deployCertManager,
  deployFrozenMessageEscapeDoorVerifier,
  deployFrozenNotesEscapeDoorVerifier,
  deployMockPredicate,
  deployNitroValidator,
  deployTeePortal,
  deployTestCertManager,
  recordContract,
} from '@oxide/l1-contracts';
import {
  type TestCertChain,
  generateTestCertChain,
  loadCertChainFromDir,
  writeCertChainToDir,
} from '@oxide/tee-attestation/fixtures/gen_test_attestation.js';

import 'dotenv/config';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedToken.json' with { type: 'json' };
import { hydrateProcessEnvForDev, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { getOrCreateAccount, setupContext } from '../lib/setup.js';

const RATE = 0n;
const GLOBAL_LIMIT = 10n ** 27n;
const TX_LIMIT = 10n ** 27n;

/** Stable sentinel prefix the cd-dev workflow greps for to capture the deploy tuple. */
const DEPLOY_OUTPUT_SENTINEL = '::oxide-deploy-output::';

/**
 * Stable sentinel prefix the cd-dev `verify-contracts` step greps for to capture the list of L1
 * contracts deployed this run (name + FQN + address + ABI-encoded constructor args), so each can be
 * source-verified on Etherscan. One JSON array on a single line, like the deploy tuple above.
 */
const VERIFICATION_MANIFEST_SENTINEL = '::oxide-verification-manifest::';

async function main() {
  const env = parseEnvFlag(process.argv);
  // `--env dev` implies `--production` (the on-chain CertManager must trust the AWS Nitro root, not
  // a local test chain). Allow `--production` on `--env local` for the GK-603 dry-run flow.
  const productionMode = env === 'dev' || process.argv.includes('--production');
  // One VK per escape-door circuit; their sha256s are recorded in the env registry so a client can
  // cross-check that the on-chain verifier it's about to trust was generated from the circuit shipped
  // in this tag.
  const frozenNotesEscapeDoorVkPath = parseStringFlag(process.argv, 'frozen-notes-escape-door-vk');
  const frozenMessageEscapeDoorVkPath = parseStringFlag(process.argv, 'frozen-message-escape-door-vk');

  let expectedRollupVersion: string | undefined;
  if (env === 'dev') {
    console.log('--env dev: hydrating L1/L2 config from SSM + Secrets Manager...');
    const config = await hydrateProcessEnvForDev();
    expectedRollupVersion = config.l2RollupVersion;
    if (!frozenNotesEscapeDoorVkPath || !frozenMessageEscapeDoorVkPath) {
      throw new Error(
        '--env dev requires --frozen-notes-escape-door-vk <path> and --frozen-message-escape-door-vk <path>. ' +
          'The cd-dev build-circuits job writes one VK per escape-door circuit and the deploy-bridge job drops ' +
          'both on disk before invoking this script.',
      );
    }
  } else if (env !== 'local') {
    // Belt-and-suspenders: parseEnvFlag already rejects unknown envs, but the assertion makes the
    // switch behaviour explicit so a future env can't accidentally inherit the local code path.
    throw new Error(`deploy_bridge: unsupported env ${env}`);
  }

  const frozenNotesEscapeDoorVkSha256 = frozenNotesEscapeDoorVkPath
    ? sha256OfFile(frozenNotesEscapeDoorVkPath, 'frozen-notes-escape-door-vk')
    : undefined;
  const frozenMessageEscapeDoorVkSha256 = frozenMessageEscapeDoorVkPath
    ? sha256OfFile(frozenMessageEscapeDoorVkPath, 'frozen-message-escape-door-vk')
    : undefined;
  if (frozenNotesEscapeDoorVkSha256) {
    console.log(
      `frozen_notes_escape_door VK sha256: ${frozenNotesEscapeDoorVkSha256} (from ${frozenNotesEscapeDoorVkPath})`,
    );
  }
  if (frozenMessageEscapeDoorVkSha256) {
    console.log(
      `frozen_message_escape_door VK sha256: ${frozenMessageEscapeDoorVkSha256} (from ${frozenMessageEscapeDoorVkPath})`,
    );
  }

  const ctx = await setupContext({ l1: true });
  const { inboxAddress, outboxAddress, registryAddress, rollupAddress } = ctx.info.l1ContractAddresses;
  console.log(
    `Registry-derived L1 addresses: registry=${registryAddress} inbox=${inboxAddress} outbox=${outboxAddress} rollup=${rollupAddress}`,
  );

  // Refuse to deploy against a testnet that's drifted from the SSM pin — the L2 token deploy + the
  // L1->L2 portal initialize message both bake `rollupVersion` into their domain separator, so a
  // mismatch produces a portal that can't talk to its own L2 contract. Operator fix: bump
  // `/oxide/dev/l2/rollup-version`.
  if (expectedRollupVersion !== undefined && String(ctx.info.rollupVersion) !== expectedRollupVersion) {
    throw new Error(
      `Aztec testnet rollupVersion=${ctx.info.rollupVersion} ≠ SSM pin /oxide/dev/l2/rollup-version=${expectedRollupVersion}. ` +
        'Refusing to deploy a portal bound to a stale rollup version. Update the SSM parameter, then re-run.',
    );
  }

  const l1Client = ctx.l1Client;
  const balance = await l1Client.getBalance({ address: l1Client.account.address });
  console.log(`L1 deployer balance: ${balance} wei`);
  if (balance === 0n) {
    throw new Error(`Deployer ${l1Client.account.address} has zero balance. Top it up via a Sepolia faucet.`);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Stage 0: provision the local TEE cert chain (skipped under --production).
  // We need the chain's `rootArgs` *before* deploying `TestCertManager` (it pins them at
  // construction). Generating now and persisting at the end means the on-chain validator and
  // the local enclave (`@oxide/tee-local`, which loads the same on-disk chain) agree on the
  // root. If a chain is already on disk, reuse it so we don't break an enclave that's already
  // bound to its leaf key + PCR0 allowlist entry.
  // Under --production the real `CertManager` is deployed instead — it has the AWS Nitro root
  // baked in as compile-time constants, so no local chain is needed and the only valid
  // attestations are ones signed by `NsmAttestationProvider` inside a real Nitro enclave.
  // ──────────────────────────────────────────────────────────────────────
  let localCertsDir: string | undefined;
  let certChain: TestCertChain | undefined;
  if (productionMode) {
    console.log(
      'Production mode: skipping local TEE cert chain. CertManager will trust the AWS Nitro root only; ' +
        'a LocalAttestationProvider-backed enclave will not be registerable against this deployment.',
    );
  } else {
    localCertsDir = resolveLocalCertsDir();
    const chainAlreadyOnDisk = existsSync(localCertsDir);
    certChain = chainAlreadyOnDisk ? loadCertChainFromDir(localCertsDir) : generateTestCertChain({ cabundleCount: 0 });
    console.log(
      chainAlreadyOnDisk
        ? `Reusing local TEE cert chain at ${localCertsDir}`
        : `Generated fresh local TEE cert chain (will persist to ${localCertsDir} at end)`,
    );
    if (!chainAlreadyOnDisk) {
      writeCertChainToDir(localCertsDir, certChain);
      console.log(`Persisted local TEE cert chain to ${localCertsDir}`);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Stage 1: L1 deploys (Sepolia)
  // ──────────────────────────────────────────────────────────────────────
  // Each deploy helper appends a record (name + FQN + ABI-encoded constructor args + address) to
  // this recorder; the manifest is emitted at the end for the cd-dev `verify-contracts` step.
  const { recorder, deployments } = createDeploymentRecorder();

  console.log('Deploying OxideTestERC20...');
  const tokenConstructorArgs = ['Test', 'TST', l1Client.account.address];
  const { address: tokenAddress } = await deployL1Contract(
    l1Client,
    OxideTestERC20Abi,
    OxideTestERC20Bytecode,
    tokenConstructorArgs,
  );
  recordContract(recorder, {
    name: 'OxideTestERC20',
    fqn: 'src/oxide/mocks/OxideTestERC20.sol:OxideTestERC20',
    address: tokenAddress,
    abi: OxideTestERC20Abi,
    args: tokenConstructorArgs,
  });
  console.log(`  OxideTestERC20: ${tokenAddress}`);

  let certManagerAddress;
  if (productionMode) {
    console.log('Deploying CertManager (AWS Nitro root, production)...');
    certManagerAddress = await deployCertManager(l1Client, recorder);
    console.log(`  CertManager: ${certManagerAddress}`);
  } else {
    console.log('Deploying TestCertManager (bound to local cert chain root)...');
    certManagerAddress = await deployTestCertManager(l1Client, certChain!.rootArgs, recorder);
    console.log(`  TestCertManager: ${certManagerAddress}`);
  }

  console.log('Deploying NitroValidator...');
  const nitroValidatorAddress = await deployNitroValidator(l1Client, certManagerAddress, recorder);
  console.log(`  NitroValidator: ${nitroValidatorAddress}`);

  console.log('Deploying MockPredicate...');
  const predicateAddress = await deployMockPredicate(l1Client, true, recorder);
  console.log(`  MockPredicate: ${predicateAddress}`);

  // Auto-generated Honk verifiers, one per escape-door circuit. The portal calls
  // `frozenNotesEscapeDoorVerifier` from `withdrawFrozenNotes` and `frozenMessageEscapeDoorVerifier` from
  // `withdrawFrozenMessage`.
  console.log('Deploying FrozenNotesEscapeDoorVerifier...');
  const frozenNotesEscapeDoorVerifierAddress = await deployFrozenNotesEscapeDoorVerifier(l1Client, recorder);
  console.log(`  FrozenNotesEscapeDoorVerifier: ${frozenNotesEscapeDoorVerifierAddress}`);

  console.log('Deploying FrozenMessageEscapeDoorVerifier...');
  const frozenMessageEscapeDoorVerifierAddress = await deployFrozenMessageEscapeDoorVerifier(l1Client, recorder);
  console.log(`  FrozenMessageEscapeDoorVerifier: ${frozenMessageEscapeDoorVerifierAddress}`);

  console.log('Deploying TEEPortal...');
  const portal = await deployTeePortal(
    l1Client,
    {
      owner: EthAddress.fromString(l1Client.account.address),
      certManager: certManagerAddress,
      nitroValidator: nitroValidatorAddress,
      predicate: predicateAddress,
      underlying: EthAddress.fromString(tokenAddress.toString()),
      aztec: {
        inbox: inboxAddress,
        outbox: outboxAddress,
        rollup: rollupAddress,
        registry: registryAddress,
        frozenNotesEscapeDoorVerifier: frozenNotesEscapeDoorVerifierAddress,
        frozenMessageEscapeDoorVerifier: frozenMessageEscapeDoorVerifierAddress,
        rollupVersion: BigInt(ctx.info.rollupVersion),
      },
      rate: RATE,
      globalLimit: GLOBAL_LIMIT,
      txLimit: TX_LIMIT,
    },
    recorder,
  );
  const portalAddress = portal.address;
  console.log(`  TEEPortal: ${portalAddress}`);

  // ──────────────────────────────────────────────────────────────────────
  // Stage 2: L2 deploys (testnet, sponsored-FPC fees)
  // ──────────────────────────────────────────────────────────────────────
  console.log('Loading or deploying L2 deployer alias...');
  const deployer = await getOrCreateAccount('deployer', ctx.wallet, ctx.paymentMethod);

  console.log('Deploying L2 AssertedTokenContract bound to L1 portal (sponsored fee, real proof, ~10s)...');
  const assertedTokenArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  const assertedTokenDeployer = new ContractDeployer(assertedTokenArtifact, ctx.wallet);
  const portalEthAddress = EthAddress.fromString(portalAddress.toString());
  const { contract: l2Token, receipt: l2TokenReceipt } = await assertedTokenDeployer
    .deploy([portalEthAddress, 'Test', 'TST', 6])
    .send({ from: deployer.address, fee: { paymentMethod: ctx.paymentMethod } });
  console.log(`  L2 AssertedTokenContract: ${l2Token.address.toString()}`);
  console.log(`  deploy tx: ${l2TokenReceipt.txHash.toString()} (block ${l2TokenReceipt.blockNumber})`);

  // ──────────────────────────────────────────────────────────────────────
  // Stage 3: wire L1 portal to L2 token
  // ──────────────────────────────────────────────────────────────────────
  console.log('Initializing L1 portal with L2 token address...');
  const { txHash: initTxHash } = await portal.initialize(l2Token.address.toField(), { waitForReceipt: true });
  console.log(`  initialize tx: ${initTxHash}`);

  // ──────────────────────────────────────────────────────────────────────
  // Output
  // ──────────────────────────────────────────────────────────────────────
  console.log('');
  console.log('Done. Add the following to scripts/.env:');
  console.log('');
  console.log(`TOKEN_ADDRESS=${tokenAddress}`);
  console.log(`CERT_MANAGER_ADDRESS=${certManagerAddress}`);
  console.log(`NITRO_VALIDATOR_ADDRESS=${nitroValidatorAddress}`);
  console.log(`PREDICATE_ADDRESS=${predicateAddress}`);
  console.log(`FROZEN_NOTES_ESCAPE_DOOR_VERIFIER_ADDRESS=${frozenNotesEscapeDoorVerifierAddress}`);
  console.log(`FROZEN_MESSAGE_ESCAPE_DOOR_VERIFIER_ADDRESS=${frozenMessageEscapeDoorVerifierAddress}`);
  console.log(`PORTAL_ADDRESS=${portalAddress}`);
  console.log(`L2_TOKEN_ADDRESS=${l2Token.address.toString()}`);
  if (!productionMode) {
    console.log(`OXIDE_TEE_LOCAL_CERTS_DIR=${localCertsDir}`);
  }

  // The structured tuple cd-dev consumes. A single JSON line behind a sentinel keeps the rest of
  // the script's logging human-readable while remaining trivially `jq`-parseable from a workflow
  // step (`grep "^${SENTINEL}" | sed "s|^${SENTINEL}||" | jq .`). All addresses are stringified
  // because viem hexes / AztecAddress have inconsistent JSON.stringify behavior.
  const deployOutput = {
    env,
    portal: portalAddress.toString(),
    l2Token: l2Token.address.toString(),
    predicate: predicateAddress.toString(),
    frozenNotesEscapeDoorVerifier: frozenNotesEscapeDoorVerifierAddress.toString(),
    frozenMessageEscapeDoorVerifier: frozenMessageEscapeDoorVerifierAddress.toString(),
    certManager: certManagerAddress.toString(),
    nitroValidator: nitroValidatorAddress.toString(),
    token: tokenAddress.toString(),
    rollupVersion: String(ctx.info.rollupVersion),
    frozenNotesEscapeDoorVkSha256: frozenNotesEscapeDoorVkSha256 ?? null,
    frozenMessageEscapeDoorVkSha256: frozenMessageEscapeDoorVkSha256 ?? null,
  };
  console.log('');
  console.log(`${DEPLOY_OUTPUT_SENTINEL}${JSON.stringify(deployOutput)}`);

  // Verification manifest: every L1 contract deployed above, with its foundry FQN and ABI-encoded
  // constructor args, so the cd-dev `verify-contracts` step can source-verify each on Etherscan.
  console.log(`${VERIFICATION_MANIFEST_SENTINEL}${JSON.stringify(deployments)}`);
}

/**
 * Default to `<scripts package>/.local-certs/`. `import.meta.url` resolves against the compiled JS
 * (`dest/deploy/deploy_bridge.js`), so `..` twice lands at the scripts package root regardless of
 * cwd. Overridable via `OXIDE_TEE_LOCAL_CERTS_DIR` for tests / non-default layouts.
 */
function resolveLocalCertsDir(): string {
  const fromEnv = process.env.OXIDE_TEE_LOCAL_CERTS_DIR;
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.local-certs');
}

function sha256OfFile(filePath: string, flagName: string): string {
  const resolved = path.resolve(filePath);
  if (!existsSync(resolved)) {
    throw new Error(`--${flagName} path does not exist: ${resolved}`);
  }
  return createHash('sha256').update(readFileSync(resolved)).digest('hex');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
