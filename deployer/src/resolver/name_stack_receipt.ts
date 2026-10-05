import { TxExecutionResult, TxHash, TxStatus } from '@aztec/stdlib/tx';

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Address, createPublicClient, http, parseAbi } from 'viem';

import { deploymentAztecNode } from '../lib/aztec_node.js';
import { resolve } from '../lib/aws_param_helpers.js';
import { cleanCommit, parseJson, record, requireValue, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { maxUnitIdLength, unitIdPattern } from '../lib/unit_id.js';
import {
  type CatalogRef,
  catalogPath,
  fetchCatalogBytes,
  fetchCatalogJson,
  parseCatalogRef,
  publishCatalogFile,
  publishCatalogJson,
} from '../lib/s3_catalog_store.js';
import {
  type Store,
  type Current as UnitCurrent,
  dependency,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  requireSatisfied,
  s3Store,
  sameIdentity,
  sameRef,
} from '../lib/unit_record.js';
import { relayerUnit } from '../relayer/relayer.js';
import { checkResolverPreRelayer } from './check_resolver_pre_relayer.js';
import {
  type NameStackBody,
  type NameStackReceipt,
  liveNamePreflight,
  nameStackAnchor,
  nameStackUnit,
  parseContractChoices,
  readContractSeed,
  requireUnchangedContracts,
  resolveNameStack,
  resolverPins,
} from './name_stack_record.js';

export type Current = UnitCurrent<NameStackBody>;

const activationAbi = parseAbi([
  'struct K1Point { uint256 x; uint256 y; }',
  'struct ResolverOperator { K1Point publicKey; bytes32 l2Address; string url; address oxidePortal; }',
  'function getResolverOperator(address resolverOperator) view returns (ResolverOperator)',
  'function balanceOf(address account) view returns (uint256)',
]);

/** The CCIP-Read URL template the smoke operator registers for a gateway. */
export function operatorGatewayUrl(publicUrl: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/{sender}/{data}.json`;
}

export function readNameStackCurrent(store: Store, id: string): Current | undefined {
  return readCurrent(store, nameStackUnit, id);
}

// The provisioned receipt behind the current pointer: the pointer target itself, or the one an activation names.
export function currentProvisioned(store: Store, current: Current): NameStackReceipt {
  if (current.record.stage === 'provisioned') return current.record;
  const provisioned = readRecord(store, nameStackUnit, current.record.provisioned);
  requireValue(
    provisioned.stage === 'provisioned' && provisioned.id === current.record.id,
    'activated receipt names another provisioned receipt',
  );
  return provisioned;
}

// The latest activated revision behind `current`, following `previous`; undefined when the ID was never activated.
export function lastActivated(store: Store, current: Current): NameStackReceipt | undefined {
  for (let ref = current.record.previous; ref; ) {
    const revision = readRecord(store, nameStackUnit, ref);
    if (revision.stage === 'activated') return revision;
    ref = revision.previous;
  }
  return undefined;
}

export function publishNameStackPlan(args: string[]): void {
  const [file, bucket, environment, id, stage, ...extra] = args;
  requireValue(
    file && bucket && environment && id && stage && extra.length === 0,
    'usage: publish_name_stack_plan PLAN_FILE BUCKET ENVIRONMENT NAMESTACK_ID STAGE',
  );
  requireValue(
    unitIdPattern.test(id) && id.length <= maxUnitIdLength &&
      [
        'stealth-deposit',
        'name-registration',
        'resolver',
        'foundation',
        'foundation-bootstrap',
        'foundation-retire',
        'runtime',
      ].includes(stage),
    'invalid name stack plan identity',
  );
  const ref = publishCatalogFile(
    bucket,
    catalogPath(environment, `deployments/name-stack/${id}/plans/${stage}`),
    file,
    digest =>
      `${digest}/${
        stage.endsWith('foundation') || stage.startsWith('foundation') || stage === 'runtime'
          ? 'terraform.tfplan'
          : 'plan.json'
      }`,
  );
  console.log(JSON.stringify(ref, null, 2));
}

export function publishNameStackImage(args: string[]): void {
  const [imageFile, bucket, environment, id, outputFile, ...extra] = args;
  requireValue(
    imageFile && bucket && environment && id && outputFile && extra.length === 0,
    'usage: publish_name_stack_image IMAGE_JSON BUCKET ENVIRONMENT NAMESTACK_ID OUTPUT_REF',
  );
  const image = record(parseJson(readFileSync(imageFile), 'resolver image'), 'resolver image');
  const sourceCommit = cleanCommit();
  requireValue(
    image.sourceCommit === sourceCommit &&
      /^sha256:[a-f0-9]{64}$/.test(String(image.digest)) &&
      String(image.image).endsWith(`@${image.digest}`),
    'resolver image differs from checkout or digest',
  );
  const value = {
    environment,
    namestackId: id,
    sourceCommit,
    image,
    resolverPin: resolverPins(),
    proofSmoke: 'linux/amd64 passed',
  };
  const ref = publishCatalogJson(bucket, environment, `deployments/name-stack/${id}/image`, value);
  writeFileSync(outputFile, `${JSON.stringify(ref, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(ref, null, 2));
}

function bootstrapRef(
  bucket: string,
  environment: string,
  id: string,
  foundation: Record<string, unknown>,
): CatalogRef {
  const prefix = catalogPath(environment, `deployments/name-stack/${id}/bootstrap/`);
  const listing = record(
    parseJson(
      run('aws', [
        's3api',
        'list-objects-v2',
        '--bucket',
        bucket,
        '--prefix',
        prefix,
        '--region',
        deployEnvironment().region,
        '--output',
        'json',
        '--no-cli-pager',
      ]).stdout,
      'bootstrap receipts',
    ),
    'bootstrap receipts',
  );
  requireValue(listing.IsTruncated !== true, 'too many bootstrap receipts');
  const matches = (Array.isArray(listing.Contents) ? listing.Contents : [])
    .map(value => String(record(value, 'bootstrap object').Key))
    .filter(key => new RegExp(`^${prefix}[a-f0-9]{64}\\.json$`).test(key));
  const secretArn = String(record(foundation.secret_arns, 'secret ARNs')['db-app']);
  const version = run('aws', [
    'secretsmanager',
    'get-secret-value',
    '--secret-id',
    secretArn,
    '--query',
    'VersionId',
    '--output',
    'text',
    '--no-cli-pager',
  ]).stdout.trim();
  const selected = matches
    .map(key => {
      const ref = { path: key, sha256: key.slice(prefix.length, -5) };
      return { ref, receipt: record(fetchCatalogJson(bucket, ref), 'bootstrap receipt') };
    })
    .filter(
      ({ receipt }) =>
        receipt.environment === environment &&
        receipt.namestackId === id &&
        receipt.migrationVerified === true &&
        receipt.stateKey === `resolver/${environment}/${id}/foundation/terraform.tfstate` &&
        receipt.dbIdentifier === foundation.db_identifier &&
        receipt.dbAppSecretArn === secretArn &&
        receipt.dbAppSecretVersion === version &&
        bootstrapRetired(foundation),
    );
  requireValue(
    selected.length === 1,
    'name stack has no unique bootstrap receipt for the current DB credential version',
  );
  return selected[0]!.ref;
}

export function verifyNameStackBootstrap(args: string[]): void {
  const [bucket, environment, id, foundationFile, ...extra] = args;
  requireValue(
    bucket && environment && id && foundationFile && extra.length === 0,
    'usage: verify_name_stack_bootstrap BUCKET ENVIRONMENT NAMESTACK_ID FOUNDATION_OUTPUT_JSON',
  );
  const foundation = output(foundationFile);
  requireValue(
    foundation.environment === environment && foundation.namestack_id === id,
    'foundation namespace differs from name stack',
  );
  console.log(JSON.stringify(bootstrapRef(bucket, environment, id, foundation), null, 2));
}

export function publishNameStackBootstrap(args: string[]): void {
  const [foundationFile, bucket, environment, id, instanceId, commandId, ...extra] = args;
  requireValue(
    foundationFile && bucket && environment && id && instanceId && commandId && extra.length === 0,
    'usage: publish_name_stack_bootstrap FOUNDATION_OUTPUT_JSON BUCKET ENVIRONMENT NAMESTACK_ID INSTANCE_ID SSM_COMMAND_ID',
  );
  requireValue(/^i-[a-f0-9]+$/.test(instanceId) && /^[a-f0-9-]{36}$/.test(commandId), 'invalid migration SSM evidence');
  const foundation = output(foundationFile);
  requireValue(
    foundation.environment === environment && foundation.namestack_id === id && bootstrapRetired(foundation),
    'bootstrap host is not retired',
  );
  const invocation = record(
    parseJson(
      run('aws', [
        'ssm',
        'get-command-invocation',
        '--command-id',
        commandId,
        '--instance-id',
        instanceId,
        '--output',
        'json',
        '--no-cli-pager',
      ]).stdout,
      'migration SSM command',
    ),
    'migration SSM command',
  );
  requireValue(
    invocation.Status === 'Success' &&
      String(invocation.StandardOutputContent).includes('resolver application role and schema verified'),
    'database migration command did not verify the schema',
  );
  const secretArn = String(record(foundation.secret_arns, 'secret ARNs')['db-app']);
  const secretValue = record(
    parseJson(
      run('aws', ['secretsmanager', 'get-secret-value', '--secret-id', secretArn, '--output', 'json', '--no-cli-pager'])
        .stdout,
      'db-app secret response',
    ),
    'db-app secret response',
  );
  const credential = record(
    parseJson(stringField(secretValue.SecretString, 'db-app secret value'), 'db-app credential'),
    'db-app credential',
  );
  requireValue(
    typeof credential.username === 'string' &&
      credential.username.length > 0 &&
      typeof credential.password === 'string' &&
      credential.password.length > 0,
    'database application credential is missing',
  );
  const secretVersion = stringField(secretValue.VersionId, 'db-app secret version');
  const value = {
    environment,
    namestackId: id,
    stateKey: `resolver/${environment}/${id}/foundation/terraform.tfstate`,
    dbIdentifier: foundation.db_identifier,
    dbAppSecretArn: secretArn,
    dbAppSecretVersion: secretVersion,
    migrationInstanceId: instanceId,
    migrationCommandId: commandId,
    migrationVerified: true,
  };
  const ref = publishCatalogJson(bucket, environment, `deployments/name-stack/${id}/bootstrap`, value);
  console.log(JSON.stringify(ref, null, 2));
}

function output(file: string): Record<string, unknown> {
  const raw = record(parseJson(readFileSync(file), file), file);
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, record(value, `${key} output`).value]));
}

// `terraform output -json` omits null outputs, so a retired bootstrap host has no entry at all.
function bootstrapRetired(foundation: Record<string, unknown>): boolean {
  return (foundation.bootstrap_instance_id ?? null) === null;
}

export function nameStackSecretEvidence(
  environment: string,
  id: string,
  arns: Record<string, unknown>,
): {
  secretVersions: Record<string, string>;
  ownerKeystoreSecret: { arn: string; versionId: string };
} {
  // The owner keystore can fall back to the shared Portal owner. Its dedicated container then has no version.
  const owner = resolve(environment, id, ['NAME_STACK_OWNER_KEYSTORE_JSON']).get('NAME_STACK_OWNER_KEYSTORE_JSON');
  requireValue(owner?.secret, 'name stack owner keystore is missing');
  const ownerMetadata = record(
    parseJson(
      run('aws', [
        'secretsmanager',
        'get-secret-value',
        '--secret-id',
        owner.path,
        '--query',
        '{ARN:ARN,VersionId:VersionId}',
        '--output',
        'json',
        '--no-cli-pager',
      ]).stdout,
      'owner keystore secret metadata',
    ),
    'owner keystore secret metadata',
  );
  const ownerKeystoreSecret = {
    arn: stringField(ownerMetadata.ARN, 'owner keystore secret ARN'),
    versionId: stringField(ownerMetadata.VersionId, 'owner keystore secret version'),
  };
  requireValue(ownerKeystoreSecret.arn && ownerKeystoreSecret.versionId, 'owner keystore secret has no current version');
  const secretVersions = Object.fromEntries(
    Object.entries(arns)
      .filter(([name]) => name !== 'name-stack-owner-keystore')
      .map(([name, arn]) => {
        const current = run('aws', [
          'secretsmanager',
          'get-secret-value',
          '--secret-id',
          String(arn),
          '--query',
          'VersionId',
          '--output',
          'text',
          '--no-cli-pager',
        ]).stdout.trim();
        requireValue(current && current !== 'None', `${name} secret has no current version`);
        return [name, current];
      }),
  );
  // Keep the logical owner slot in the version map; the source ARN identifies which secret supplied it.
  secretVersions['name-stack-owner-keystore'] = ownerKeystoreSecret.versionId;
  return { secretVersions, ownerKeystoreSecret };
}

export async function publishProvisionedNameStack(args: string[]): Promise<void> {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: publish_name_stack_provisioned OUTPUT_DIR BUCKET ENVIRONMENT NAMESTACK_ID',
  );
  const selection = record(
    parseJson(readFileSync(path.join(directory, 'selection.json')), 'name stack selection'),
    'name stack selection',
  );
  const store = s3Store(bucket, environment);
  const bridgeRef = parseRevisionRef(selection.bridge, environment, 'bridge').ref;
  const channelRef = parseRevisionRef(selection.channel, environment, 'channel').ref;
  const choices = parseContractChoices(selection.contractChoices);
  const sourceCommit = stringField(selection.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  const resolved = resolveNameStack(store, bridgeRef, channelRef, id);
  const contractSeed = readContractSeed(environment, id, resolved.bridge);
  requireValue(cleanCommit() === sourceCommit, 'provisioned source revision differs from prepared checkout');
  requireValue(
    selection.seedSha256 === contractSeed.sha256 &&
      JSON.stringify(choices) === JSON.stringify(contractSeed.choices) &&
      selection.anchorSha256 === nameStackAnchor(resolved.requires, choices, resolverPins()) &&
      JSON.stringify(selection.resolverPin) === JSON.stringify(resolverPins()),
    'selection differs from prepared artifacts or upstream records',
  );
  const expected =
    selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'nameStack').ref;
  const previous = readNameStackCurrent(store, id);
  requireValue(sameRef(previous?.ref, expected), 'name stack current receipt changed since preparation');
  const preflight = await liveNamePreflight(resolved, choices);
  const foundation = output(path.join(directory, 'resolver-foundation.json'));
  const runtime = output(path.join(directory, 'resolver-runtime.json'));
  requireValue(
    foundation.environment === environment &&
      foundation.namestack_id === id &&
      bootstrapRetired(foundation) &&
      runtime.namestack_id === id,
    'resolver Terraform outputs disagree with name stack namespace',
  );
  const bootstrap = bootstrapRef(bucket, environment, id, foundation);
  const image = record(
    parseJson(readFileSync(path.join(directory, 'resolver-image.json')), 'resolver image'),
    'resolver image',
  );
  const digest = stringField(image.digest, 'resolver image digest', /^sha256:[a-f0-9]{64}$/);
  requireValue(image.sourceCommit === sourceCommit, 'resolver image source differs from checkout');
  const imageRef = parseCatalogRef(
    parseJson(readFileSync(path.join(directory, 'image-ref.json')), 'resolver image reference'),
    environment,
    `deployments/name-stack/${id}/image/`,
  );
  const imageRecord = record(fetchCatalogJson(bucket, imageRef), 'resolver image record');
  requireValue(
    imageRecord.environment === environment &&
      imageRecord.namestackId === id &&
      JSON.stringify(imageRecord.image) === JSON.stringify(image) &&
      JSON.stringify(imageRecord.resolverPin) === JSON.stringify(resolverPins()),
    'resolver image record differs from selected image or verifier pins',
  );
  const functionName = stringField(runtime.gateway_function_name, 'gateway function name');
  const functionResponse = record(
    parseJson(
      run('aws', ['lambda', 'get-function', '--function-name', functionName, '--output', 'json', '--no-cli-pager'])
        .stdout,
      'gateway Lambda',
    ),
    'gateway Lambda',
  );
  requireValue(
    String(record(functionResponse.Code, 'Lambda code').ImageUri).endsWith(`@${digest}`),
    'running gateway image differs from pinned digest',
  );
  const contractsFile = path.join(directory, 'name-stack-contracts.json');
  const runtimeFile = path.join(directory, 'resolver-runtime.json');
  const observed = await checkResolverPreRelayer([contractsFile, runtimeFile, 'live']);
  if (previous) {
    // The registry must still point where the current revision last saw it; an activation recorded our Resolver.
    const lastSeen =
      previous.record.stage === 'activated'
        ? previous.record.resolverPointer
        : record(previous.record.observed, 'prior observations').resolverPointer;
    requireValue(
      String(lastSeen).toLowerCase() === String(observed.resolverPointer).toLowerCase(),
      'NameRegistry resolver pointer changed since the current receipt',
    );
  }
  const contracts = record(parseJson(readFileSync(contractsFile), 'name stack contracts'), 'name stack contracts');
  requireValue(
    String(contracts.portalAddress).toLowerCase() === resolved.bridge.portal.toLowerCase(),
    'deployed contracts reference another Portal',
  );
  const accountFactoryPins = record(
    parseJson(readFileSync(path.join(directory, 'account-factory-pins.json')), 'account factory pins'),
    'account factory pins',
  );
  if (previous) requireUnchangedContracts(currentProvisioned(store, previous), contracts, accountFactoryPins);
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  for (const [contract, hash] of [
    ['factory', 'accountFactoryCodeHash'],
    ['implementation', 'accountImplementationCodeHash'],
  ] as const) {
    requireValue(
      run('cast', ['codehash', String(accountFactoryPins[contract]), '--rpc-url', rpc])
        .stdout.trim()
        .toLowerCase() === String(accountFactoryPins[hash]).toLowerCase(),
      `live account ${contract} differs from its computed pin`,
    );
  }
  const plans = Object.fromEntries(
    ['stealth-deposit', 'name-registration', 'resolver', 'foundation', 'runtime'].map(stage => {
      const ref = parseCatalogRef(
        parseJson(readFileSync(path.join(directory, 'plans', `${stage}-plan-ref.json`)), `${stage} plan reference`),
        environment,
        `deployments/name-stack/${id}/plans/${stage}/`,
      );
      fetchCatalogBytes(bucket, ref);
      return [stage, ref];
    }),
  );
  const watcherAccount = record(
    parseJson(readFileSync(path.join(directory, 'watcher-account.json')), 'funded watcher account'),
    'funded watcher account',
  );
  requireValue(BigInt(String(watcherAccount.feeJuiceBalance)) > 0n, 'watcher account funding observation is absent');
  const arns = record(foundation.secret_arns, 'resolver secret ARNs');
  const { secretVersions, ownerKeystoreSecret } = nameStackSecretEvidence(environment, id, arns);
  const receipt = {
    stage: 'provisioned',
    requires: resolved.requires,
    sourceCommit,
    contractChoices: choices,
    seedSha256: contractSeed.sha256,
    accountFactoryPins,
    resolverPin: resolverPins(),
    contracts,
    image: imageRef,
    foundation,
    runtime,
    runtimeConfig: record(
      parseJson(readFileSync(path.join(directory, 'runtime.tfvars.json')), 'runtime inputs'),
      'runtime inputs',
    ),
    watcherAccount,
    secretVersions,
    ownerKeystoreSecret,
    plans,
    bootstrap,
    state: {
      foundation: `resolver/${environment}/${id}/foundation/terraform.tfstate`,
      runtime: `resolver/${environment}/${id}/runtime/terraform.tfstate`,
    },
    observed: { ...observed, preflight },
  };
  const { ref, record: published } = publishRevision(store, nameStackUnit, id, receipt, { expected });
  writeFileSync(path.join(directory, 'name-stack-output.json'), `${JSON.stringify(published, null, 2)}\n`, {
    mode: 0o600,
  });
  console.log(JSON.stringify(ref, null, 2));
}

export async function verifyCurrentNameStack(args: string[]): Promise<void> {
  const [bucket, environment, id, ...extra] = args;
  requireValue(
    bucket && environment && id && extra.length === 0,
    'usage: verify_name_stack_current BUCKET ENVIRONMENT NAMESTACK_ID',
  );
  console.log(JSON.stringify((await requireCurrentNameStack(s3Store(bucket, environment), id)).ref, null, 2));
}

// Re-checks the current name stack against its recorded inputs and live chain and service state.
export async function requireCurrentNameStack(store: Store, id: string): Promise<Current> {
  const current = readNameStackCurrent(store, id);
  requireValue(current, 'name stack has no verified current receipt');
  const receipt = currentProvisioned(store, current);
  const choices = receipt.contractChoices;
  const resolved = resolveNameStack(
    store,
    receipt.requires.bridge!.ref,
    receipt.requires.channel!.ref,
    id,
    receipt.requires,
  );
  const contractSeed = readContractSeed(store.environment, id, resolved.bridge);
  requireValue(
    receipt.seedSha256 === contractSeed.sha256 &&
      JSON.stringify(choices) === JSON.stringify(contractSeed.choices) &&
      JSON.stringify(receipt.resolverPin) === JSON.stringify(resolverPins()),
    'current name stack anchors differ from source and artifacts',
  );
  await liveNamePreflight(resolved, choices);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-name-verify-'));
  try {
    const contracts = path.join(temporary, 'contracts.json');
    const runtime = path.join(temporary, 'runtime.json');
    const contractsValue = { ...record(receipt.contracts, 'contracts') };
    if (current.record.stage === 'activated') delete contractsValue.registryResolverPointerBefore;
    writeFileSync(contracts, JSON.stringify(contractsValue));
    writeFileSync(
      runtime,
      JSON.stringify(
        Object.fromEntries(
          Object.entries(record(receipt.runtime, 'runtime outputs')).map(([key, value]) => [key, { value }]),
        ),
      ),
    );
    const observed = await checkResolverPreRelayer([contracts, runtime, 'live']);
    if (current.record.stage === 'activated') {
      requireValue(
        String(observed.resolverPointer).toLowerCase() ===
          String(record(receipt.contracts, 'contracts').resolverAddress).toLowerCase(),
        'activated NameRegistry resolver pointer has changed',
      );
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return current;
}

function l1Receipt(rpc: string, hash: string, to: string): Record<string, unknown> {
  const receipt = record(
    parseJson(run('cast', ['receipt', hash, '--json', '--rpc-url', rpc]).stdout, 'L1 transaction receipt'),
    'L1 transaction receipt',
  );
  requireValue(
    ['0x1', 1, 'success'].includes(receipt.status as string | number) &&
      String(receipt.to).toLowerCase() === to.toLowerCase(),
    `transaction ${hash} did not succeed at expected contract`,
  );
  return receipt;
}

export async function activateNameStack(args: string[]): Promise<void> {
  const [bucket, environment, id, relayerFile, evidenceFile, ...extra] = args;
  requireValue(
    bucket && environment && id && relayerFile && evidenceFile && extra.length === 0,
    'usage: activate_name_stack BUCKET ENVIRONMENT NAMESTACK_ID RELAYER_REF SMOKE_EVIDENCE_JSON',
  );
  const store = s3Store(bucket, environment);
  const current = readNameStackCurrent(store, id);
  requireValue(current, 'activation requires a provisioned current receipt');
  const relayerRef = parseRevisionRef(
    parseJson(readFileSync(relayerFile), 'relayer reference'),
    environment,
    'relayer',
  ).ref;
  if (current.record.stage === 'activated') {
    // The activation depends on its relayer by identity: a redeployed relayer with the same ID still serves.
    requireSatisfied(
      current.record.requires.relayer,
      relayerRef,
      readRecord(store, relayerUnit, relayerRef),
      'name stack is already activated with another relayer',
    );
    await verifyCurrentNameStack([bucket, environment, id]);
    console.log(JSON.stringify(current.ref, null, 2));
    return;
  }
  requireValue(current.record.stage === 'provisioned', 'activation requires a provisioned current receipt');
  const provisioned = current.record;
  const bridgeRef = provisioned.requires.bridge!.ref;
  const choices = provisioned.contractChoices;
  const resolved = resolveNameStack(store, bridgeRef, provisioned.requires.channel!.ref, id, provisioned.requires);
  const contractSeed = readContractSeed(environment, id, resolved.bridge);
  requireValue(
    provisioned.seedSha256 === contractSeed.sha256 && JSON.stringify(choices) === JSON.stringify(contractSeed.choices),
    'provisioned anchors differ from selected inputs',
  );
  await liveNamePreflight(resolved, choices);
  const relayer = readRecord(store, relayerUnit, relayerRef);
  // The relayer serves this bridge and channel. Its fleet is its own dependency, checked when it published.
  requireValue(
    relayer.stage === 'verified' && sameIdentity(relayer.requires.channel, provisioned.requires.channel),
    'relayer is not verified for the provisioned channel',
  );
  requireValue(sameIdentity(relayer.requires.bridge, provisioned.requires.bridge), 'relayer serves another bridge');
  const evidence = record(
    parseJson(readFileSync(evidenceFile), 'activation smoke evidence'),
    'activation smoke evidence',
  );
  requireValue(
    JSON.stringify(evidence.provisioned) === JSON.stringify(current.ref) &&
      JSON.stringify(evidence.relayer) === JSON.stringify(relayerRef),
    'smoke evidence is for another provisioned or relayer revision',
  );
  const contracts = record(provisioned.contracts, 'provisioned contracts');
  const runtime = record(provisioned.runtime, 'provisioned runtime');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const client = createPublicClient({ transport: http(rpc) });
  const publicUrl = stringField(runtime.public_url, 'public gateway URL');
  const proof = record(evidence.ccip, 'external CCIP proof');
  const url = stringField(proof.url, 'external CCIP URL');
  requireValue(url.startsWith(`${publicUrl}/`), 'CCIP proof did not use selected public gateway');
  const extraData = stringField(proof.extraData, 'CCIP extra data', /^0x[a-fA-F0-9]+$/);
  const resolver = stringField(contracts.resolverAddress, 'Resolver address', /^0x[a-fA-F0-9]{40}$/);
  const resolveWithProof = (proofBytes: string) =>
    run('cast', ['call', resolver, 'resolveWithProof(bytes,bytes)(bytes)', proofBytes, extraData, '--rpc-url', rpc])
      .stdout.trim()
      .toLowerCase();
  // The gateway allocates a fresh nonce, and so a fresh SIPA, on every request, so a live fetch cannot
  // reproduce the external client's answer. Verify the client's captured response on-chain, then check
  // that the gateway still serves a proof the Resolver accepts.
  const captured = stringField(proof.response, 'captured CCIP gateway response', /^0x[a-fA-F0-9]+$/);
  requireValue(
    resolveWithProof(captured) ===
      stringField(proof.expectedResult, 'expected CCIP result', /^0x[a-fA-F0-9]+$/).toLowerCase(),
    'on-chain resolver proof result differs from external client expectation',
  );
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  requireValue(response.ok, 'external CCIP gateway request failed');
  const body = record(await response.json(), 'CCIP gateway response');
  const proofBytes = stringField(body.data, 'CCIP proof bytes', /^0x[a-fA-F0-9]+$/);
  requireValue(
    /^0x0{24}[a-f0-9]{40}$/.test(resolveWithProof(proofBytes)),
    'live gateway proof did not resolve to an address',
  );
  const operator = record(evidence.operator, 'operator record');
  const metadata = stringField(contracts.accountMetadataRegistryAddress, 'metadata registry', /^0x[a-fA-F0-9]{40}$/);
  const operatorAddress = stringField(operator.address, 'operator address', /^0x[a-fA-F0-9]{40}$/);
  requireValue(
    operatorAddress.toLowerCase() === choices.domainOwner.toLowerCase(),
    'resolver operator must be the persistent domain-owner address',
  );
  const operatorTx = l1Receipt(
    rpc,
    stringField(operator.txHash, 'operator transaction', /^0x[a-fA-F0-9]{64}$/),
    metadata,
  );
  requireValue(
    String(operatorTx.from).toLowerCase() === operatorAddress.toLowerCase(),
    'operator transaction was not sent by the selected operator',
  );
  const operatorRecord = await client.readContract({
    address: metadata.toLowerCase() as Address,
    abi: activationAbi,
    functionName: 'getResolverOperator',
    args: [operatorAddress.toLowerCase() as Address],
  });
  requireValue(
    operatorRecord.url === operatorGatewayUrl(publicUrl) &&
      operatorRecord.oxidePortal.toLowerCase() === String(contracts.portalAddress).toLowerCase() &&
      operatorRecord.l2Address.toLowerCase() ===
        String(record(provisioned.watcherAccount, 'watcher account').account).toLowerCase(),
    'operator record does not use selected gateway and Portal',
  );
  const deposit = record(evidence.fundedDeposit, 'funded-deposit exercise');
  const amount = BigInt(stringField(deposit.amount, 'funded deposit amount', /^[1-9][0-9]*$/));
  requireValue(amount > 0n, 'funded deposit amount must be positive');
  const sipa = stringField(deposit.sipa, 'test SIPA', /^0x[a-fA-F0-9]{40}$/);
  const portal = stringField(contracts.portalAddress, 'Portal', /^0x[a-fA-F0-9]{40}$/);
  const executor = resolved.channel.executor.address;
  const sweepHash = stringField(deposit.sipaSweepTxHash, 'SIPA sweep transaction', /^0x[a-fA-F0-9]{64}$/);
  const relayerHash = stringField(deposit.relayerTxHash, 'relayer sweep transaction', /^0x[a-fA-F0-9]{64}$/);
  // The watcher broadcasts a deploy-and-sweep operation, so normally the relayer's OperationExecutor
  // transaction is itself the sweep. A separate direct sweep must precede the relayer transaction.
  const relayerSweeps = sweepHash.toLowerCase() === relayerHash.toLowerCase();
  const relayerSweep = l1Receipt(rpc, relayerHash, executor);
  const sweep = relayerSweeps ? relayerSweep : l1Receipt(rpc, sweepHash, sipa);
  const logs = Array.isArray(sweep.logs) ? sweep.logs.map(value => record(value, 'SIPA sweep log')) : [];
  const emitted = (address: string, signature: string) => {
    const topic = run('cast', ['sig-event', signature]).stdout.trim().toLowerCase();
    return logs.some(
      log =>
        String(log.address).toLowerCase() === address.toLowerCase() &&
        Array.isArray(log.topics) &&
        String(log.topics[0]).toLowerCase() === topic,
    );
  };
  requireValue(
    emitted(portal, 'Deposit(bytes32,uint256,bytes32,uint256)'),
    'test SIPA sweep emitted no Portal deposit',
  );
  if (relayerSweeps) {
    requireValue(emitted(sipa, 'Sweep(uint256,uint256)'), 'relayer transaction did not sweep the test SIPA');
  } else {
    requireValue(
      BigInt(String(sweep.blockNumber)) < BigInt(String(relayerSweep.blockNumber)),
      'relayer sweep did not follow the funded SIPA deposit',
    );
  }
  const balances = deposit.balances;
  requireValue(Array.isArray(balances) && balances.length >= 2, 'missing funded-deposit token balance evidence');
  const token = stringField(deposit.token, 'deposit token', /^0x[a-fA-F0-9]{40}$/);
  requireValue(
    token.toLowerCase() === resolved.seed.underlyingAddress.toLowerCase(),
    'funded-deposit token differs from Portal underlying',
  );
  const holders = new Set(
    balances.map(value =>
      stringField(record(value, 'balance').address, 'balance holder', /^0x[a-fA-F0-9]{40}$/).toLowerCase(),
    ),
  );
  requireValue(
    holders.has(sipa.toLowerCase()) && holders.has(portal.toLowerCase()),
    'balance evidence must include SIPA and Portal',
  );
  for (const item of balances) {
    const balance = record(item, 'token balance');
    const holder = stringField(balance.address, 'balance holder', /^0x[a-fA-F0-9]{40}$/);
    requireValue(
      BigInt(String(balance.beforeBlock)) < BigInt(String(balance.afterBlock)),
      'token balance block order is invalid',
    );
    for (const point of ['before', 'after'] as const) {
      const block = stringField(balance[`${point}Block`], `${point} block`, /^[0-9]+$/);
      const observed = await client.readContract({
        address: token.toLowerCase() as Address,
        abi: activationAbi,
        functionName: 'balanceOf',
        args: [holder.toLowerCase() as Address],
        blockNumber: BigInt(block),
      });
      requireValue(observed === BigInt(String(balance[point])), `token balance ${point} differs from on-chain history`);
    }
    if (holder.toLowerCase() === sipa.toLowerCase()) {
      requireValue(
        BigInt(String(balance.before)) >= amount && BigInt(String(balance.after)) === 0n,
        'test SIPA was not emptied by the sweep',
      );
    }
    if (holder.toLowerCase() === portal.toLowerCase()) {
      requireValue(
        BigInt(String(balance.after)) > BigInt(String(balance.before)),
        'Portal underlying balance did not increase',
      );
    }
  }
  const aztecUrl = stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL');
  const l2Receipt = await deploymentAztecNode(aztecUrl).getTxReceipt(
    TxHash.fromString(stringField(deposit.l2TxHash, 'L2 broadcast transaction', /^0x[a-fA-F0-9]{64}$/)),
  );
  // A smoke check, not a finality gate: like upstream's deploy smoke, a checkpointed, successful tx is enough.
  requireValue(
    [TxStatus.CHECKPOINTED, TxStatus.PROVEN, TxStatus.FINALIZED].includes(l2Receipt.status as TxStatus),
    'funded-deposit broadcast is not checkpointed on L2',
  );
  requireValue(l2Receipt.executionResult === TxExecutionResult.SUCCESS, 'funded-deposit broadcast reverted on L2');
  const registry = stringField(contracts.nameRegistryAddress, 'NameRegistry', /^0x[a-fA-F0-9]{40}$/);
  const registryOwner = run('cast', ['call', registry, 'owner()(address)', '--rpc-url', rpc]).stdout.trim();
  // A re-activation finds the registry already updated; the transaction comes from the last activated revision.
  let resolverTxHash =
    typeof evidence.resolverTxHash === 'string'
      ? evidence.resolverTxHash
      : String(lastActivated(store, current)?.resolverTxHash ?? '');
  const currentPointer = run('cast', ['call', registry, 'resolver()(address)', '--rpc-url', rpc]).stdout.trim();
  const priorPointer = stringField(
    record(provisioned.observed, 'provisioned observations').resolverPointer,
    'provisioned resolver pointer',
    /^0x[a-fA-F0-9]{40}$/,
  );
  requireValue(
    currentPointer.toLowerCase() === resolver.toLowerCase() ||
      currentPointer.toLowerCase() === priorPointer.toLowerCase(),
    'NameRegistry points to another resolver',
  );
  if (currentPointer.toLowerCase() !== resolver.toLowerCase()) {
    const keyStore = stringField(process.env.NAME_STACK_OWNER_KEYSTORE, 'owner keystore path');
    const passwordFile = stringField(process.env.NAME_STACK_OWNER_PASSWORD_FILE, 'owner password file');
    const signer = run('cast', [
      'wallet',
      'address',
      '--keystore',
      keyStore,
      '--password-file',
      passwordFile,
    ]).stdout.trim();
    requireValue(signer.toLowerCase() === registryOwner.toLowerCase(), 'activation signer is not NameRegistry owner');
    const simulation = run('cast', [
      'call',
      '--from',
      signer,
      registry,
      'updateResolver(address)',
      resolver,
      '--rpc-url',
      rpc,
    ]).stdout.trim();
    requireValue(simulation === '0x', 'NameRegistry update simulation failed');
    resolverTxHash = run('cast', [
      'send',
      registry,
      'updateResolver(address)',
      resolver,
      '--keystore',
      keyStore,
      '--password-file',
      passwordFile,
      '--rpc-url',
      rpc,
      '--async',
    ]).stdout.trim();
    console.error(`NameRegistry resolver transaction: ${resolverTxHash}`);
  }
  stringField(resolverTxHash, 'resolver update transaction', /^0x[a-fA-F0-9]{64}$/);
  l1Receipt(rpc, resolverTxHash, registry);
  requireValue(
    run('cast', ['call', registry, 'resolver()(address)', '--rpc-url', rpc]).stdout.trim().toLowerCase() ===
      resolver.toLowerCase(),
    'NameRegistry resolver pointer did not update',
  );
  const receipt = {
    stage: 'activated',
    requires: { ...provisioned.requires, relayer: dependency('identity', relayerRef, relayer) },
    provisioned: current.ref,
    contractChoices: choices,
    resolverPin: provisioned.resolverPin,
    smoke: evidence,
    resolverOperator: operatorAddress,
    resolverTxHash,
    resolverPointer: resolver,
    activatedAt: new Date().toISOString(),
  };
  const { ref, record: published } = publishRevision(store, nameStackUnit, id, receipt, { expected: current.ref });
  writeFileSync(
    path.join(path.dirname(evidenceFile), 'name-stack-output.json'),
    `${JSON.stringify(published, null, 2)}\n`,
    { mode: 0o600 },
  );
  console.log(JSON.stringify(ref, null, 2));
}
