import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type Address,
  type Hex,
  type PublicClient,
  TransactionReceiptNotFoundError,
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { checkAccount } from '../lib/aws_param_helpers.js';
import {
  address,
  bytes32,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  run,
  stringField,
} from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { waitForReceipt } from '../lib/l1_receipt.js';
import { sha256 } from '../lib/s3_catalog_store.js';

export type Json = Record<string, unknown>;
export const decimal = /^(0|[1-9][0-9]*)$/;
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
export function operatorAddress(value: unknown, what: string): Address {
  const result = stringField(value, what, address) as Address;
  requireValue(!/^0x0{40}$/i.test(result), `${what} must not be zero`);
  return result;
}
export const serialize = (value: unknown): string =>
  JSON.stringify(value, (_, item) => (typeof item === 'bigint' ? item.toString() : item), 2) + '\n';

export function parseArguments(args: string[], command: string) {
  const [file, directory, ...flags] = args;
  let write = false;
  let secret: string | undefined;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--write' && !write) {
      write = true;
    } else if (flags[i] === '--key-secret' && !secret) {
      secret = stringField(flags[++i], 'key secret', /\S/);
    } else {
      throw new Error(`unknown or repeated option: ${flags[i]}`);
    }
  }
  requireValue(file && directory, `usage: ${command} CONFIG_JSON OUTPUT_DIRECTORY [--write] [--key-secret SECRET_ID]`);
  const input = record(parseJson(readFileSync(file), 'operator configuration'), 'operator configuration');
  return { input, directory: requireIgnoredOutput(directory), write, secret };
}

function signerKey(secret: string | undefined, directory: string): Hex {
  let value = process.env.OPERATOR_PRIVATE_KEY;
  if (secret) {
    requireValue(!value, 'use either OPERATOR_PRIVATE_KEY or --key-secret');
    const environment = deployEnvironment();
    checkAccount(environment.name);
    const response = record(
      parseJson(
        run('aws', [
          'secretsmanager',
          'get-secret-value',
          '--secret-id',
          secret,
          '--region',
          environment.region,
          '--output',
          'json',
          '--no-cli-pager',
        ]).stdout,
        'signer secret',
      ),
      'signer secret',
    );
    value = stringField(response.SecretString, 'signer secret value');
    if (value.trim().startsWith('{')) {
      const stored = record(parseJson(value, 'signer keystore secret'), 'signer keystore secret');
      const keystore = path.join(directory, 'signer-keystore.json');
      writeFileSync(keystore, stringField(stored.keystore, 'keystore'), { mode: 0o600 });
      try {
        const output = execFileSync(
          'cast',
          ['wallet', 'decrypt-keystore', '--keystore-dir', directory, 'signer-keystore.json'],
          {
            env: { ...process.env, CAST_UNSAFE_PASSWORD: stringField(stored.password, 'keystore password') },
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        value = /0x[0-9a-fA-F]{64}/.exec(output)?.[0];
      } catch {
        throw new Error('cannot decrypt the signer keystore');
      } finally {
        rmSync(keystore, { force: true });
      }
    }
  }
  const text = value?.trim();
  return stringField(
    text && !text.startsWith('0x') ? `0x${text}` : text,
    'OPERATOR_PRIVATE_KEY or signer secret',
    bytes32,
  ) as Hex;
}

export class OperationJournal {
  private readonly file: string;
  private readonly state: Json;
  constructor(
    readonly directory: string,
    context: Json,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = path.join(directory, 'operation.json');
    try {
      this.state = record(parseJson(readFileSync(this.file), 'operation journal'), 'operation journal');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      this.state = { context, transactions: {}, bindings: {} };
    }
    requireValue(
      isDeepStrictEqual(this.state.context, context),
      'output directory belongs to another operation or configuration',
    );
  }
  private save(): void {
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, serialize(this.state), { mode: 0o600, flush: true });
    renameSync(temporary, this.file);
  }
  bind(name: string, value: unknown, write: boolean): void {
    const bindings = record(this.state.bindings, 'journal bindings');
    if (Object.hasOwn(bindings, name)) {
      requireValue(isDeepStrictEqual(bindings[name], value), `${name} changed since this operation started`);
    } else if (write) {
      bindings[name] = value;
      this.save();
    }
  }
  transaction(id: string): { hash: Hex; serialized: Hex } | undefined {
    const value = record(this.state.transactions, 'journal transactions')[id];
    if (!value) {
      return undefined;
    }
    const item = record(value, 'journal transaction');
    const serialized = stringField(item.serialized, 'signed transaction', /^0x[0-9a-f]+$/i) as Hex;
    const hash = stringField(item.hash, 'transaction hash', bytes32) as Hex;
    requireValue(keccak256(serialized) === hash, 'journal transaction hash mismatch');
    return { hash, serialized };
  }
  signed(id: string, serialized: Hex): Hex {
    requireValue(!this.transaction(id), 'transaction is already signed');
    const hash = keccak256(serialized);
    record(this.state.transactions, 'journal transactions')[id] = { hash, serialized };
    this.save();
    return hash;
  }
}

export async function journaledTransaction(
  client: PublicClient,
  journal: OperationJournal,
  id: string,
  sign: () => Promise<Hex>,
) {
  let transaction = journal.transaction(id);
  if (!transaction) {
    const serialized = await sign();
    transaction = { hash: journal.signed(id, serialized), serialized };
  }
  let receipt;
  try {
    receipt = await client.getTransactionReceipt({ hash: transaction.hash });
  } catch (error) {
    if (!(error instanceof TransactionReceiptNotFoundError)) {
      throw error;
    }
  }
  if (!receipt) {
    try {
      requireValue(
        (await client.sendRawTransaction({ serializedTransaction: transaction.serialized })) === transaction.hash,
        'broadcast returned another hash',
      );
    } catch (error) {
      if (!/already known|known transaction|nonce too low/i.test(String(error))) {
        throw error;
      }
    }
    receipt = await waitForReceipt(client, transaction.hash);
  }
  requireValue(receipt.status === 'success', `transaction reverted: ${transaction.hash}`);
  return receipt;
}

export async function operatorContext(args: string[], command: string) {
  const options = parseArguments(args, command);
  const environment = deployEnvironment();
  const signer = operatorAddress(options.input.signer, 'signer');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const client = createPublicClient({ transport: http(rpc, { retryCount: 0 }) });
  requireValue((await client.getChainId()) === environment.chain.chainId, 'L1 RPC is on another chain');
  requireValue(
    (await client.getBlock({ blockNumber: 0n })).hash === environment.chain.genesisHash,
    'L1 genesis hash differs from the environment',
  );
  const registryCode = await client.getCode({ address: environment.chain.registryAddress as Address });
  requireValue(
    registryCode && keccak256(registryCode) === environment.chain.registryCodeHash,
    'Aztec Registry code differs from the environment',
  );
  const journal = new OperationJournal(options.directory, {
    command,
    environment: environment.name,
    chainId: environment.chain.chainId,
    signer: signer.toLowerCase(),
    inputSha256: sha256(Buffer.from(serialize(options.input))),
  });
  const lock = path.join(options.directory, 'write.lock');
  const release = () => {
    if (options.write) {
      rmSync(lock, { force: true });
    }
  };
  if (options.write) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
    } catch {
      throw new Error(
        'this output directory has a write.lock; check that its operator process has stopped before removing the lock',
      );
    }
    process.once('exit', release);
  }
  let account: ReturnType<typeof privateKeyToAccount> | undefined;
  try {
    account = options.write ? privateKeyToAccount(signerKey(options.secret, options.directory)) : undefined;
    requireValue(!account || sameAddress(account.address, signer), 'signing key does not match the configured signer');
  } catch (error) {
    release();
    process.removeListener('exit', release);
    throw error;
  }
  const chain = {
    id: environment.chain.chainId,
    name: environment.name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  };
  async function send(id: string, to: Address, data: Hex) {
    requireValue(options.write && account, 'transactions need --write');
    journal.bind(`transaction:${id}`, { to: to.toLowerCase(), data }, true);
    const receipt = await journaledTransaction(client as PublicClient, journal, id, async () => {
      const pending = await client.getTransactionCount({ address: signer, blockTag: 'pending' });
      requireValue(
        pending === (await client.getTransactionCount({ address: signer, blockTag: 'latest' })),
        'signer has pending transactions; wait before starting another operation',
      );
      const wallet = createWalletClient({ account, chain, transport: http(rpc, { retryCount: 0 }) });
      const request = await wallet.prepareTransactionRequest({ account, to, data, nonce: pending });
      return wallet.signTransaction(request);
    });
    writeFileSync(path.join(options.directory, `${id}-receipt.json`), serialize(receipt), { mode: 0o600 });
    return receipt;
  }
  return {
    ...options,
    environment,
    signer,
    client: client as PublicClient,
    journal,
    send,
    close: () => {
      release();
      process.removeListener('exit', release);
    },
  };
}

export function report(directory: string, value: unknown): void {
  writeFileSync(path.join(directory, 'result.json'), serialize(value), { mode: 0o600 });
  console.log(serialize(value).trim());
}
