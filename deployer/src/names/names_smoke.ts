import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  type Abi,
  type Account,
  type Address,
  type Hex,
  concatHex,
  createPublicClient,
  createWalletClient,
  decodeAbiParameters,
  decodeErrorResult,
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  keccak256,
  padHex,
  parseAbi,
  parseAbiParameters,
  stringToHex,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { namehash, packetToBytes } from 'viem/ens';

import { parseSeed } from '../bridge/parse_bridge_seed.js';
import { noSipaBroadcasterReason } from '../composer/compose_deployment.js';
import { readForwardingTable } from '../forwarding_table/forwarding_table.js';
import { address, bytes32, parseJson, record, requireValue, root, stringField } from '../lib/commands.js';
import { type CatalogRef } from '../lib/s3_catalog_store.js';
import { parseRevisionRef, s3Store, sameIdentity, sameRef } from '../lib/unit_record.js';
import { readOperator } from '../resolver/operator.js';
import { readAccounts } from './accounts.js';
import { nameCoreBridges, nameCoreSeed, nameCoreSipaFactories, nameCoreTableRows, readNameCore } from './name_core.js';
import { feeTokenRow, rowFees } from './table_rows.js';
import { waitForReceipt } from '../lib/l1_receipt.js';

// The end-to-end smoke flow of a deployment entry. It produces the evidence the composer checks: a registered test
// name and a CCIP proof through the operator's public gateway. The funded-deposit step is skipped: the resolver does
// not broadcast SIPAs, and the smoke does not broadcast the sweep yet (OX-2408). Each step records its result in
// OUT_DIR/smoke-state.json and is skipped on a rerun, so an interrupted smoke resumes where it stopped. A state file
// belongs to one set of unit revisions.

type Json = Record<string, unknown>;
type State = {
  label?: string;
  keys?: { bootstrap: Hex; user: Hex; r1: { qx: Hex; qy: Hex } };
  units?: Record<string, CatalogRef>;
  name?: string;
  nameHash?: Hex;
  registrationSweepTx?: Hex;
  registrationSipa?: Address;
  registeredAccount?: Address;
  ccip?: { url: string; extraData: Hex; response: Hex; expectedResult: Hex; sipa: Address };
};

// The recovery commitment of the test registration SIPA; the smoke never recovers it.
const recoveryCommitment = padHex('0x5e0c', { size: 32 });

function env(name: string): string {
  return stringField(process.env[name], name);
}

function log(message: string, fields: Json = {}): void {
  console.error(
    JSON.stringify({ at: new Date().toISOString(), message, ...fields }, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    ),
  );
}

function artifactAbi(directory: string, file: string): Abi {
  const artifact = path.join(root, 'dist', directory, 'artifacts', `${file}.sol`, `${file}.json`);
  requireValue(existsSync(artifact), `missing ${artifact}; build the name contracts first`);
  return record(parseJson(readFileSync(artifact), artifact), artifact).abi as Abi;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function write(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export type SmokeRefs = { accounts: CatalogRef; nameCore: CatalogRef; forwardingTable: CatalogRef; operator: CatalogRef };
// names_smoke BUCKET ENVIRONMENT ACCOUNTS_REF NAME_CORE_REF FORWARDING_TABLE_REF OPERATOR_REF OUT_DIR
export async function namesSmoke(args: string[]): Promise<void> {
  const [bucket, environment, accountsFile, nameCoreFile, tableFile, operatorFile, out, ...extra] = args;
  requireValue(
    bucket && environment && accountsFile && nameCoreFile && tableFile && operatorFile && out && extra.length === 0,
    'usage: names_smoke BUCKET ENVIRONMENT ACCOUNTS_REF NAME_CORE_REF FORWARDING_TABLE_REF OPERATOR_REF OUT_DIR',
  );
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const stateFile = path.join(out, 'smoke-state.json');
  const state = (existsSync(stateFile) ? parseJson(readFileSync(stateFile), stateFile) : {}) as State;
  const save = () => write(stateFile, state);

  // Everything the smoke touches comes from the unit receipts it names.
  const store = s3Store(bucket, environment);
  const ref = (file: string, kind: 'accounts' | 'nameCore' | 'forwardingTable' | 'operator') =>
    parseRevisionRef(parseJson(readFileSync(file), file), environment, kind).ref;
  const refs: SmokeRefs = {
    accounts: ref(accountsFile, 'accounts'),
    nameCore: ref(nameCoreFile, 'nameCore'),
    forwardingTable: ref(tableFile, 'forwardingTable'),
    operator: ref(operatorFile, 'operator'),
  };
  if (state.units) {
    requireValue(
      (Object.keys(refs) as (keyof SmokeRefs)[]).every(name => sameRef(state.units![name], refs[name])),
      'the smoke state belongs to other unit revisions; start from an empty OUT_DIR',
    );
  } else {
    state.units = refs;
    save();
  }
  const accounts = readAccounts(store, refs.accounts);
  const nameCore = readNameCore(store, refs.nameCore);
  const table = readForwardingTable(store, refs.forwardingTable);
  const operatorRecord = readOperator(store, refs.operator);
  requireValue(sameIdentity(nameCore.requires.accounts, accounts), 'name-core is bound to other accounts');
  requireValue(sameIdentity(nameCore.requires.forwardingTable, table), 'the SIPA factories of name-core pin another forwarding table');
  requireValue(
    sameRef(operatorRecord.requires.nameCore!.ref, refs.nameCore) &&
      sameIdentity(operatorRecord.requires.accounts, accounts) &&
      sameIdentity(operatorRecord.requires.forwardingTable, table),
    'the operator serves another name-core, other accounts or another forwarding table',
  );
  // Registration settles in the fee token, so the smoke registers and deposits through the fee token's row.
  const tableRows = nameCoreTableRows(nameCore);
  const feeKey = feeTokenRow(tableRows, nameCoreSeed(nameCore).feeTokenAddress);
  const feeRow = tableRows[feeKey]!;
  const bridge = nameCoreBridges(store, nameCore)[feeKey]!;
  const seed = parseSeed(store.fetch(bridge.seed));
  const contracts = nameCore.contracts;
  const sipaFactories = nameCoreSipaFactories(nameCore);
  const choices = nameCoreSeed(nameCore);
  const a = {
    token: seed.underlyingAddress as Address,
    portal: bridge.portal as Address,
    factory: sipaFactories.registration as Address,
    nameRegistry: accounts.contracts.nameRegistry as Address,
    metadata: accounts.contracts.accountMetadataRegistry as Address,
    resolver: contracts.resolver as Address,
    entryPoint: contracts.entryPoint as Address,
    accountFactory: accounts.contracts.accountFactory as Address,
  };
  // The operator's L2 account is both the operator entry's L2 address and the test name's L2 recipient.
  const operatorL2 = stringField(
    record(operatorRecord.watcherAccount, 'operator L2 account').account,
    'operator L2 account',
    bytes32,
  ) as Hex;
  requireValue(
    operatorRecord.entry.forwardingTable.toLowerCase() === table.table.toLowerCase() &&
      operatorRecord.entry.l2Address.toLowerCase() === operatorL2.toLowerCase(),
    'the operator entry does not point at the forwarding table and the operator L2 account',
  );
  const rollupVersion = BigInt(bridge.rollupVersion);
  // The registration SIPA keeps the row's beneficiary fee before the controller checks the balance floor.
  const registrationFees = rowFees(feeRow, sipaFactories.registration);
  requireValue(registrationFees, `row ${feeKey} lists no registration SIPA factory of ${nameCore.id}`);
  const registrationFunding =
    BigInt(choices.registrationMin) + BigInt(choices.registrationFee) + BigInt(registrationFees.beneficiaryFee);

  const rpc = env('ETH_RPC_URL');
  const chain = defineChain({
    id: bridge.l1ChainId,
    name: `chain-${bridge.l1ChainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  const transport = http(rpc);
  const publicClient = createPublicClient({ chain, transport });
  // The owner key pays for the smoke transactions; the domain owner key signs the name claim.
  const owner = privateKeyToAccount(env('OWNER_PRIVATE_KEY') as Hex);
  const domainOwner = privateKeyToAccount(env('DOMAIN_OWNER_PRIVATE_KEY') as Hex);
  // The domain owner of adopted accounts can be a key that never leaves its signer, so the environment holds no key
  // for it, and DOMAIN_OWNER_KEYSTORE falls back to the name owner's. Without the key the smoke cannot register its
  // test name, and every later step needs that name: it records the whole names smoke as skipped.
  if (domainOwner.address.toLowerCase() !== accounts.domainOwner.toLowerCase()) {
    requireValue(!state.name, 'the smoke already started with another domain owner key; start from an empty OUT_DIR');
    log('names smoke skipped: the environment holds no key of the accounts domain owner', {
      domainOwner: accounts.domainOwner,
      key: domainOwner.address,
    });
    const skipped = { status: 'skipped', reason: 'no-domain-owner-key' };
    const evidence = { ...refs, names: skipped, fundedDeposit: skipped };
    write(path.join(out, 'smoke-evidence.json'), evidence);
    console.log(JSON.stringify(evidence, null, 2));
    return;
  }
  const ownerWallet = createWalletClient({ account: owner, chain, transport });
  const abis = {
    name: artifactAbi('l1_name_registration', 'NameRegistry'),
    metadata: artifactAbi('l1_name_registration', 'AccountMetadataRegistry'),
    accountFactory: artifactAbi('l1_name_registration', 'OxideAccountFactory'),
    sipa: artifactAbi('l1_name_registration', 'RegistrationSIPA'),
    factory: artifactAbi('l1_name_registration', 'RegistrationSIPAFactory'),
    resolver: artifactAbi('l1_resolver', 'Resolver'),
    token: parseAbi([
      'function transfer(address,uint256) returns (bool)',
      'function balanceOf(address) view returns (uint256)',
    ]),
    entry: parseAbi([
      'function getNonce(address sender, uint192 key) view returns (uint256)',
      'struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }',
      'function getUserOpHash(PackedUserOperation userOp) view returns (bytes32)',
    ]),
    account: parseAbi([
      'struct AuthKey { bytes32 qx; bytes32 qy; }',
      'function addAuthKey(AuthKey key, bytes metadata)',
      'function execute(bytes32 mode, bytes executionData) payable',
    ]),
  };
  const read = <T>(at: Address, abi: Abi, functionName: string, args: unknown[] = []) =>
    publicClient.readContract({ address: at, abi, functionName, args }) as Promise<T>;
  const send = async (account: Account, at: Address, abi: Abi, functionName: string, args: unknown[], gas?: bigint) => {
    const wallet = createWalletClient({ account, chain, transport });
    const hash = await wallet.writeContract({
      address: at,
      abi,
      functionName,
      args,
      chain,
      account,
      ...(gas ? { gas } : {}),
    });
    const receipt = await waitForReceipt(publicClient, hash);
    requireValue(receipt.status === 'success', `${functionName} failed: ${hash}`);
    return receipt;
  };
  const encode = (types: string[], values: unknown[]) =>
    encodeAbiParameters(
      types.map(type => ({ type })),
      values,
    );
  const point = (key: Hex) => {
    const raw = privateKeyToAccount(key).publicKey.slice(4);
    return { x: BigInt(`0x${raw.slice(0, 64)}`), y: BigInt(`0x${raw.slice(64)}`) };
  };

  if (!state.keys) {
    const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
    const scalar = (value: string | undefined) =>
      padHex(toHex(Buffer.from(stringField(value, 'P-256 key part'), 'base64url')), { size: 32 });
    state.keys = {
      bootstrap: generatePrivateKey(),
      user: generatePrivateKey(),
      r1: { qx: scalar(jwk.x), qy: scalar(jwk.y) },
    };
    state.label = `smoke-${nameCore.id}-${Math.floor(Date.now() / 1000)}`;
    save();
  }
  const keys = state.keys;
  if (!state.registrationSweepTx) {
    const bootstrap = privateKeyToAccount(keys.bootstrap);
    const name = `${state.label}.oxide.eth`;
    const nameHash = namehash(name);
    const accountAddress = await read<Address>(a.accountFactory, abis.accountFactory, 'predictAccountAddress', [
      bootstrap.address,
    ]);
    const userRecord = {
      l2Address: operatorL2,
      rollupVersion,
      publicKey: point(keys.user),
      resolverOperator: operatorRecord.operator as Address,
    };
    const recordData = encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'bytes32' },
        {
          type: 'tuple',
          components: [
            { name: 'l2Address', type: 'bytes32' },
            { name: 'rollupVersion', type: 'uint256' },
            {
              name: 'publicKey',
              type: 'tuple',
              components: [
                { name: 'x', type: 'uint256' },
                { name: 'y', type: 'uint256' },
              ],
            },
            { name: 'resolverOperator', type: 'address' },
          ],
        },
      ],
      [accountAddress, nameHash, userRecord],
    );
    const registrationData = encode(
      ['bytes', 'uint256', 'bytes32', 'bytes32'],
      [recordData, BigInt(choices.registrationFee), recoveryCommitment, operatorL2],
    );
    const intentHash = keccak256(registrationData);
    const sipaArgs = [intentHash, recoveryCommitment, true];
    const sipa = await read<Address>(a.factory, abis.factory, 'predictSIPA', sipaArgs);
    const code = await publicClient.getCode({ address: sipa });
    if (!code || code === '0x') await send(owner, a.factory, abis.factory, 'deploySIPA', sipaArgs);
    const held = await read<bigint>(a.token, abis.token, 'balanceOf', [sipa]);
    if (held < registrationFunding) {
      await send(owner, a.token, abis.token, 'transfer', [sipa, registrationFunding - held]);
    }
    const deadline = (await publicClient.getBlock()).timestamp + 86_400n;
    let nonce = BigInt(Date.now());
    while (await read<boolean>(a.nameRegistry, abis.name, 'usedDomainOwnerNonces', [nonce])) nonce += 1n;
    const domainSignature = await domainOwner.signTypedData({
      domain: {
        name: 'Oxide NameRegistry',
        version: '1',
        chainId: bridge.l1ChainId,
        verifyingContract: a.nameRegistry,
      },
      types: {
        NameClaim: [
          { name: 'nameHash', type: 'bytes32' },
          { name: 'userAddress', type: 'address' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      primaryType: 'NameClaim',
      message: { nameHash, userAddress: accountAddress, nonce, deadline },
    });
    const consentHash = keccak256(
      encode(['bytes', 'uint256', 'address', 'address'], [recordData, BigInt(bridge.l1ChainId), a.metadata, sipa]),
    );
    const personal = keccak256(
      encode(['bytes32', 'bytes32'], [keccak256(stringToHex('PersonalSign(bytes prefixed)')), consentHash]),
    );
    const accountDomain = keccak256(
      encode(
        ['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
        [
          keccak256(stringToHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')),
          keccak256(stringToHex('OxideAccount')),
          keccak256(stringToHex('1')),
          BigInt(bridge.l1ChainId),
          accountAddress,
        ],
      ),
    );
    const consentSignature = await bootstrap.sign({ hash: keccak256(concatHex(['0x1901', accountDomain, personal])) });
    // Empty metadata takes no extra words, so the key gets the base limit, and the batch adds its own.
    const implementation = await read<Address>(a.factory, abis.factory, 'IMPLEMENTATION');
    const verificationGas = await read<bigint>(implementation, abis.sipa, 'R1_INSTALL_VERIFICATION_GAS');
    const callGas =
      (await read<bigint>(implementation, abis.sipa, 'R1_INSTALL_CALL_GAS_BASE')) +
      (await read<bigint>(implementation, abis.sipa, 'R1_INSTALL_BATCH_CALL_GAS'));
    const addAuthKey = encodeFunctionData({
      abi: abis.account,
      functionName: 'addAuthKey',
      args: [{ qx: keys.r1.qx, qy: keys.r1.qy }, '0x'],
    });
    const op = {
      sender: accountAddress,
      nonce: await read<bigint>(a.entryPoint, abis.entry, 'getNonce', [accountAddress, 0n]),
      initCode: '0x' as Hex,
      callData: encodeFunctionData({
        abi: abis.account,
        functionName: 'execute',
        args: [
          padHex('0x01', { size: 32, dir: 'right' }),
          encodeAbiParameters(parseAbiParameters('(address target,uint256 value,bytes data)[]'), [
            [{ target: accountAddress, value: 0n, data: addAuthKey }],
          ]),
        ],
      }),
      // The SIPA rebuilds this UserOp with its own limits, so the signed hash must use the same ones.
      accountGasLimits: padHex(toHex((verificationGas << 128n) | callGas), { size: 32 }),
      preVerificationGas: 0n,
      gasFees: padHex('0x00', { size: 32 }),
      paymasterAndData: '0x' as Hex,
      signature: '0x' as Hex,
    };
    const r1Signature = await bootstrap.sign({
      hash: await read<Hex>(a.entryPoint, abis.entry, 'getUserOpHash', [op]),
    });
    const proofs = encodeAbiParameters(
      [
        { type: 'bytes' },
        { type: 'address' },
        {
          type: 'tuple',
          components: [
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
            { name: 'signature', type: 'bytes' },
          ],
        },
        {
          type: 'tuple',
          components: [
            { name: 'fee', type: 'uint256' },
            { name: 'minDeposit', type: 'uint256' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
            { name: 'signature', type: 'bytes' },
          ],
        },
        {
          type: 'tuple',
          components: [
            {
              name: 'keys',
              type: 'tuple[]',
              components: [
                {
                  name: 'key',
                  type: 'tuple',
                  components: [
                    { name: 'qx', type: 'bytes32' },
                    { name: 'qy', type: 'bytes32' },
                  ],
                },
                { name: 'metadata', type: 'bytes' },
              ],
            },
            { name: 'signature', type: 'bytes' },
          ],
        },
      ],
      [
        consentSignature,
        bootstrap.address,
        { nonce, deadline, signature: domainSignature },
        { fee: 0n, minDeposit: 0n, nonce: 0n, deadline: 0n, signature: '0x' },
        { keys: [{ key: { qx: keys.r1.qx, qy: keys.r1.qy }, metadata: '0x' }], signature: r1Signature },
      ],
    );
    const sweepArgs = [a.token, owner.address, registrationData, proofs];
    await publicClient.simulateContract({
      account: owner,
      address: sipa,
      abi: abis.sipa,
      functionName: 'sweep',
      args: sweepArgs,
    });
    const sweep = await send(owner, sipa, abis.sipa, 'sweep', sweepArgs, 8_000_000n);
    requireValue(
      (await read<Address>(a.nameRegistry, abis.name, 'ownerOf', [nameHash])).toLowerCase() ===
        accountAddress.toLowerCase(),
      'test name is owned by another account',
    );
    Object.assign(state, {
      name, nameHash, registrationSweepTx: sweep.transactionHash,
      registrationSipa: sipa, registeredAccount: accountAddress,
    });
    save();
    log('test name registered', { name, account: accountAddress, sweep: sweep.transactionHash });
  }

  if (!state.ccip) {
    const inner = encodeFunctionData({
      abi: parseAbi(['function addr(bytes32 node) view returns (address)']),
      functionName: 'addr',
      args: [state.nameHash!],
    });
    const lookup = encodeFunctionData({
      abi: abis.resolver,
      functionName: 'resolve',
      args: [toHex(packetToBytes(state.name!)), inner],
    });
    // Behind a load-balanced RPC, the call can land on a node that hasn't seen the registration yet and revert
    // without the OffchainLookup, so other reverts are retried until the deadline.
    let revert: Hex | undefined;
    for (const deadline = Date.now() + 180_000; !revert; await sleep(4_000)) {
      try {
        await publicClient.request({ method: 'eth_call', params: [{ to: a.resolver, data: lookup }, 'latest'] });
        break;
      } catch (error) {
        for (let cause: unknown = error; cause && !revert; cause = (cause as { cause?: unknown }).cause) {
          const data = (cause as { data?: unknown }).data;
          if (typeof data === 'string' && data.startsWith('0x556f1830')) revert = data as Hex;
        }
        if (!revert && Date.now() > deadline) throw error;
      }
    }
    requireValue(revert, 'resolve did not request an OffchainLookup');
    const decoded = decodeErrorResult({ abi: abis.resolver, data: revert });
    const [sender, urls, callData, , extraData] = decoded.args as [Address, string[], Hex, Hex, Hex];
    requireValue(
      decoded.errorName === 'OffchainLookup' && sender.toLowerCase() === a.resolver.toLowerCase(),
      'the Resolver requested an unexpected OffchainLookup',
    );
    const url = urls[0]!.replace('{sender}', a.resolver.toLowerCase()).replace('{data}', callData.toLowerCase());
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    requireValue(response.ok, `gateway returned HTTP ${response.status}`);
    const proof = stringField(
      record(await response.json(), 'gateway response').data,
      'gateway proof',
      /^0x[a-fA-F0-9]+$/,
    ) as Hex;
    const expectedResult = await read<Hex>(a.resolver, abis.resolver, 'resolveWithProof', [proof, extraData]);
    const [sipa] = decodeAbiParameters(parseAbiParameters('address'), expectedResult);
    state.ccip = { url, extraData, response: proof, expectedResult, sipa };
    save();
    log('CCIP lookup resolved', { sipa });
  }

  const baseEvidence = {
    ...refs,
    registration: {
      name: state.name, nameHash: state.nameHash, sweepTxHash: state.registrationSweepTx,
      sipa: state.registrationSipa, account: state.registeredAccount,
    },
    ccip: {
      url: state.ccip.url,
      extraData: state.ccip.extraData,
      response: state.ccip.response,
      expectedResult: state.ccip.expectedResult,
    },
  };
  // Nothing broadcasts a funded SIPA on L2 any more, so the smoke funds no deposit. See OX-2408.
  const evidence = { ...baseEvidence, fundedDeposit: { status: 'skipped', reason: noSipaBroadcasterReason } };
  write(path.join(out, 'smoke-evidence.json'), evidence);
  console.log(JSON.stringify(evidence, null, 2));
}
