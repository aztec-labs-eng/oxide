/**
 * Hash parity for the registration XMTP-binding UserOp, against a real EntryPoint v0.8.
 *
 * The client signs the userOpHash of an operation it never sends; the controller rebuilds that operation on L1 and
 * hands it to the EntryPoint. A v0.8 userOpHash is EIP-712 — `toTypedDataHash(domainSeparator, structHash)` over the
 * ("ERC4337","1",chainId,entryPoint) domain — not a keccak of the packed op, so an approximation of either half
 * produces a signature that only fails at sweep time, on-chain, per registration. Anvil plus the real EntryPoint
 * bytecode is the only thing that settles it, so the builder is checked against the deployed contract and against an
 * independent transcription of the formula, and every field the hash must depend on is mutated to prove it does.
 */
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  concatHex,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  encodeAbiParameters,
  http,
  keccak256,
  parseAbiParameters,
  stringToHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { OxideAccountAbi } from './artifacts.js';
import { deployEntryPoint } from './deploy/index.js';
import { type PackedUserOperation, getUserOpHash, packU128LimbsToBytes32 } from './entrypoint.js';
import {
  ENTRY_POINT_V08,
  XMTP_BINDING_USER_OP_GAS,
  XMTP_BINDING_USER_OP_NONCE,
  XMTP_KV_KEY,
  buildXmtpBindingUserOp,
  buildXmtpBindingUserOpForSigning,
  signedXmtpBindingUserOp,
} from './xmtp_binding.js';

/** Anvil's first dev account, funded at genesis. */
const DEPLOYER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');

/** The owner's predicted 4337 account — the only sender the controller will rebuild the op for. */
const ACCOUNT = '0x1111111111111111111111111111111111111111' as Address;
/** A well-formed 86-byte binding envelope: version(1) ++ xmtp address(20) ++ secp256k1 sig(65). */
const BINDING = concatHex(['0x01', `0x${'22'.repeat(20)}`, `0x${'33'.repeat(65)}`]) as Hex;

const EIP712_DOMAIN_TYPEHASH = keccak256(
  stringToHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
);
const PACKED_USEROP_TYPEHASH = keccak256(
  stringToHex(
    'PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)',
  ),
);

/** An independent transcription of EntryPoint v0.8's `getUserOpHash`, kept out of `src` so it can never be the thing
 *  under test's own implementation. */
function referenceUserOpHash(op: PackedUserOperation, chainId: number, entryPoint: Address): Hex {
  const domainSeparator = keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32,bytes32,bytes32,uint256,address'), [
      EIP712_DOMAIN_TYPEHASH,
      keccak256(stringToHex('ERC4337')),
      keccak256(stringToHex('1')),
      BigInt(chainId),
      entryPoint,
    ]),
  );
  const structHash = keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32,address,uint256,bytes32,bytes32,bytes32,uint256,bytes32,bytes32'), [
      PACKED_USEROP_TYPEHASH,
      op.sender,
      op.nonce,
      keccak256(op.initCode),
      keccak256(op.callData),
      op.accountGasLimits,
      op.preVerificationGas,
      op.gasFees,
      keccak256(op.paymasterAndData),
    ]),
  );
  return keccak256(concatHex(['0x1901', domainSeparator, structHash]));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function waitForListening(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const onStdout = (data: Buffer) => {
      if (data.toString().includes('Listening on')) {
        child.stdout!.off('data', onStdout);
        child.stdout!.resume();
        child.stderr!.resume();
        resolve();
      }
    };
    child.stdout!.on('data', onStdout);
    child.stderr!.on('data', (data: Buffer) => (stderr += data.toString()));
    child.on('error', reject);
    child.on('exit', code => reject(new Error(`anvil exited with ${code}: ${stderr}`)));
  });
}

describe('XMTP binding UserOp hash parity', () => {
  let anvil: ChildProcess;
  let url: string;
  let publicClient: PublicClient;
  let walletClient: WalletClient;
  /** Where the EntryPoint actually deployed, before its runtime was copied to the canonical address. */
  let deployedEntryPoint: Address;

  beforeAll(async () => {
    const port = await freePort();
    url = `http://127.0.0.1:${port}`;
    anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', String(port), '--chain-id', String(foundry.id)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForListening(anvil);
    publicClient = createPublicClient({ chain: foundry, transport: http(url) });
    walletClient = createWalletClient({ account: DEPLOYER, chain: foundry, transport: http(url) });

    // The account pins `entryPoint()` to the canonical v0.8 address, so the hash the client signs is only the right
    // one when it comes from an EntryPoint living there. OZ's EIP712 rebuilds the separator whenever `address(this)`
    // differs from the constructor's, so the relocated runtime reports the canonical domain.
    deployedEntryPoint = await deployEntryPoint(walletClient, publicClient);
    const runtime = await publicClient.getCode({ address: deployedEntryPoint });
    await publicClient.request({ method: 'anvil_setCode' as any, params: [ENTRY_POINT_V08, runtime] as any });
  }, 60_000);

  afterAll(() => {
    anvil?.kill('SIGKILL');
    anvil?.stdout?.destroy();
    anvil?.stderr?.destroy();
  });

  test("the builder's hash is the deployed EntryPoint's getUserOpHash", async () => {
    const { userOp, userOpHash } = await buildXmtpBindingUserOpForSigning(publicClient, {
      account: ACCOUNT,
      binding: BINDING,
    });
    expect(userOpHash).toBe(await getUserOpHash(publicClient, ENTRY_POINT_V08, userOp));
  });

  test('the deployed EntryPoint agrees with an independent EIP-712 transcription', async () => {
    const userOp = buildXmtpBindingUserOp({ account: ACCOUNT, binding: BINDING });
    expect(await getUserOpHash(publicClient, ENTRY_POINT_V08, userOp)).toBe(
      referenceUserOpHash(userOp, foundry.id, ENTRY_POINT_V08),
    );
  });

  // Every field below is one the controller must rebuild byte-identically. A hash that ignored any of them would let
  // a relayer swap it after the client signed.
  const mutations: [string, (op: PackedUserOperation) => PackedUserOperation][] = [
    ['sender', op => ({ ...op, sender: '0x2222222222222222222222222222222222222222' })],
    ['nonce', op => ({ ...op, nonce: op.nonce + 1n })],
    ['callData', op => ({ ...op, callData: concatHex([op.callData, '0xff']) })],
    [
      'verificationGasLimit',
      op => ({ ...op, accountGasLimits: packU128LimbsToBytes32(1n, XMTP_BINDING_USER_OP_GAS.callGasLimit) }),
    ],
    [
      'callGasLimit',
      op => ({ ...op, accountGasLimits: packU128LimbsToBytes32(XMTP_BINDING_USER_OP_GAS.verificationGasLimit, 1n) }),
    ],
    ['preVerificationGas', op => ({ ...op, preVerificationGas: op.preVerificationGas + 1n })],
    ['gasFees', op => ({ ...op, gasFees: packU128LimbsToBytes32(1n, 1n) })],
    ['initCode', op => ({ ...op, initCode: '0xdeadbeef' })],
    ['paymasterAndData', op => ({ ...op, paymasterAndData: '0xdeadbeef' })],
  ];

  test.each(mutations)('the hash changes when %s changes', async (_field, mutate) => {
    const userOp = buildXmtpBindingUserOp({ account: ACCOUNT, binding: BINDING });
    const baseline = await getUserOpHash(publicClient, ENTRY_POINT_V08, userOp);
    expect(await getUserOpHash(publicClient, ENTRY_POINT_V08, mutate(userOp))).not.toBe(baseline);
  });

  // What the controller does at sweep: rebuild the op from the record's account and binding and attach the
  // transported signature. A rebuilt op that hashed differently would invalidate the very signature it carries.
  test('an op rebuilt for the signature hashes to what the client signed', async () => {
    const signature = `0x${'9a'.repeat(65)}` as Hex;
    const { userOp, userOpHash } = await buildXmtpBindingUserOpForSigning(publicClient, {
      account: ACCOUNT,
      binding: BINDING,
    });
    const rebuilt = signedXmtpBindingUserOp(ACCOUNT, BINDING, signature);
    expect(rebuilt).toEqual({ ...userOp, signature });
    expect(await getUserOpHash(publicClient, ENTRY_POINT_V08, rebuilt)).toBe(userOpHash);
  });

  test('the hash changes when the EntryPoint address changes', async () => {
    const userOp = buildXmtpBindingUserOp({ account: ACCOUNT, binding: BINDING });
    // Byte-identical code, different address: only the EIP-712 domain's `verifyingContract` differs.
    expect(await getUserOpHash(publicClient, deployedEntryPoint, userOp)).not.toBe(
      await getUserOpHash(publicClient, ENTRY_POINT_V08, userOp),
    );
  });

  test('the hash changes when the chain id changes', async () => {
    const userOp = buildXmtpBindingUserOp({ account: ACCOUNT, binding: BINDING });
    const baseline = await getUserOpHash(publicClient, ENTRY_POINT_V08, userOp);
    try {
      await publicClient.request({ method: 'anvil_setChainId' as any, params: [1] as any });
      // A chain-pinned client would reject the mismatched id, so this read goes out unpinned.
      const unpinned = createPublicClient({ transport: http(url) });
      const moved = await getUserOpHash(unpinned, ENTRY_POINT_V08, userOp);
      expect(moved).not.toBe(baseline);
      expect(moved).toBe(referenceUserOpHash(userOp, 1, ENTRY_POINT_V08));
    } finally {
      await publicClient.request({ method: 'anvil_setChainId' as any, params: [foundry.id] as any });
    }
  });
});

describe('the constrained XMTP binding UserOp', () => {
  const userOp = buildXmtpBindingUserOp({ account: ACCOUNT, binding: BINDING });

  test('carries nothing the controller cannot rebuild from the record', () => {
    expect(userOp.sender).toBe(ACCOUNT);
    expect(userOp.nonce).toBe(XMTP_BINDING_USER_OP_NONCE);
    expect(userOp.initCode).toBe('0x');
    expect(userOp.paymasterAndData).toBe('0x');
    expect(userOp.signature).toBe('0x');
    // Zero gas fees: the required prefund is zero, so the account needs no ETH and the bundler absorbs the gas.
    expect(userOp.gasFees).toBe(`0x${'00'.repeat(32)}`);
    expect(userOp.accountGasLimits).toBe(
      packU128LimbsToBytes32(XMTP_BINDING_USER_OP_GAS.verificationGasLimit, XMTP_BINDING_USER_OP_GAS.callGasLimit),
    );
    expect(userOp.preVerificationGas).toBe(XMTP_BINDING_USER_OP_GAS.preVerificationGas);
  });

  test('calls setData on the account itself, not an ERC-7821 batch', () => {
    const { functionName, args } = decodeFunctionData({ abi: OxideAccountAbi, data: userOp.callData });
    expect(functionName).toBe('setData');
    expect(args).toEqual([XMTP_KV_KEY, BINDING]);
  });

  test('pins the KV slot to keccak256("OBSIDION_XMTP_BINDING")', () => {
    expect(XMTP_KV_KEY).toBe(keccak256(stringToHex('OBSIDION_XMTP_BINDING')));
  });

  test('pins the canonical EntryPoint v0.8 address', () => {
    expect(ENTRY_POINT_V08).toBe('0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108');
  });

  // `RegistrationController` hardcodes the same three numbers, so a drift on either side is a signature the
  // EntryPoint rejects. Pinned as literals rather than derived, so the Solidity side can be diffed against them.
  test('pins the gas the controller rebuilds the op with', () => {
    expect(XMTP_BINDING_USER_OP_GAS).toEqual({
      verificationGasLimit: 150_000n,
      callGasLimit: 400_000n,
      preVerificationGas: 0n,
    });
    expect(userOp.accountGasLimits).toBe(packU128LimbsToBytes32(150_000n, 400_000n));
  });
});
