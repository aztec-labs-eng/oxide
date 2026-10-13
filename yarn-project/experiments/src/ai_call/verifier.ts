import { CallExecutorAbi } from '@oxide/l1-contracts/abis/CallExecutor.js';

import {
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  type Hex,
  type Log,
  type PublicActions,
  type PublicClient,
  type TestActions,
  decodeErrorResult,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  isAddress,
  isHex,
  parseAbiItem,
  parseEventLogs,
  toFunctionSignature,
  zeroAddress,
} from 'viem';

import type { AbiSource } from './abi_source.js';
import { type CallPayload, type OutputCheck, assertCallPayload, encodeCallPayload } from './call_payload.js';
import { type CallProposal, EXTERNAL_PROTOCOL, PLACEHOLDERS } from './planner.js';
import { type CuratedToken, type Registry, findCuratedToken } from './registry.js';

/** An anvil client, usually on a mainnet fork. The simulation reverts every change it makes. */
export type SimulationClient = PublicActions & TestActions & { request: (args: any) => Promise<any> };

/** What a simulation of `CallExecutor.execute` needs. */
export interface SimulateExecuteArgs {
  executor: Address;
  executorAmount: bigint;
  payload: CallPayload;
  targetAbi?: Abi;
}

/** Runs `execute` as the portal would, without a lasting change to the chain. The result is advice only. */
export type SimulateExecute = (args: SimulateExecuteArgs) => Promise<SimulationResult>;

/** The outcome the user confirmed in the wallet. Deterministic code fills it. The model never touches it. */
export interface ConfirmedOutcome {
  /** Picked by the user from the curated token list. */
  token: CuratedToken;
  /** The user's own L1 address that receives the output. */
  recipient: Address;
  /** The least output the user accepts, in base units. Without it, the wallet quotes the simulation less slippage. */
  minOut?: bigint;
}

/** What the wallet knows. None of it comes from the model. */
export interface VerifyContext {
  registry: Registry;
  /** A contract the user named that is not in the registry, with its ABI from a verified-source registry (Tier B). */
  external?: AbiSource;
  executor: Address;
  asset: { address: Address; symbol: string; decimals: number };
  /** The amount the portal gives the executor: the withdrawal amount less the prover tip and the funding cut. */
  executorAmount: bigint;
  /** The portal's `FPC_FUNDING_CUT`, which a fallback redeposit pays again. */
  fpcFundingCut?: bigint;
  outcome: ConfirmedOutcome;
  relayerTip: bigint;
  fallbackRelayerTip: bigint;
  fallbackRecipientCommitment: Hex;
  postFreezeFallbackRecipient: Address;
  deadline: bigint;
  minGas: bigint;
  /** How far under the simulated output the quoted minimum lands. The default is 50 (0.5%). */
  slippageBps?: bigint;
}

/**
 * Tier A: a target from the curated registry. Tier B: a contract the user named, allowed only because the whole
 * outcome is a curated-token balance delta to the user. Tier C: an outcome that no balance check can assert.
 */
export type TargetTier = 'A' | 'B' | 'C';

export interface SimulationResult {
  status: 'settled' | 'fell-back' | 'reverted';
  detail: string;
  /** The balance change of each output check, in check order. */
  deltas: bigint[];
  spent?: bigint;
  leftover?: bigint;
  gasUsed?: bigint;
  /** Tokens other than the asset that the call left in the executor. They would be stuck there. */
  strandedTokens: Address[];
}

export interface Verdict {
  approved: boolean;
  tier?: TargetTier;
  /** Why the verifier refuses. Empty when it approves. */
  problems: string[];
  /** The plain-language review to show the user before they sign the withdrawal. */
  review: string[];
  /** The payload to commit to. Present only when the verifier approves. */
  payload?: CallPayload;
  simulation?: SimulationResult;
}

const BPS = 10_000n;
const DEFAULT_SLIPPAGE_BPS = 50n;
const SIMULATION_GAS = 15_000_000n;
const SIMULATION_TIP_RECIPIENT: Address = '0x00000000000000000000000000000000000071fe';
/** A stand-in contract for the ETH balance reads of a simulated block. */
const BALANCE_READER: Address = '0x00000000000000000000000000000000000BA1a5';
/** `return(0, 32)` of `balance(calldataload(0))`. */
const BALANCE_READER_CODE: Hex = '0x6000353160005260206000f3';

class Refusal extends Error {}

interface ResolvedTarget {
  tier: TargetTier;
  address: Address;
  abi: Abi;
  origin: string;
  /** Tier A only: the function signatures the registry allows. */
  actions?: string[];
}

interface Fill {
  recipient: Address;
  executor: Address;
  spendable: bigint;
  deadline: bigint;
  registry: Registry;
}

function sameAddress(a: string, b: string): boolean {
  return isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && getAddress(a) === getAddress(b);
}

function resolveTarget(proposal: CallProposal, ctx: VerifyContext): ResolvedTarget {
  const protocol = ctx.registry.protocols.find(p => p.id === proposal.protocol);
  if (protocol) {
    return {
      tier: 'A',
      address: getAddress(protocol.address),
      abi: protocol.abi,
      origin: `curated registry: ${protocol.name}`,
      actions: protocol.actions,
    };
  }
  if (proposal.protocol === EXTERNAL_PROTOCOL && ctx.external) {
    return { tier: 'B', address: getAddress(ctx.external.address), abi: ctx.external.abi, origin: ctx.external.origin };
  }
  throw new Refusal(`"${proposal.protocol}" is neither a registry protocol nor the contract you named.`);
}

/** Refuses an outcome that no curated balance check can assert (Tier C). */
function assertAssertableOutcome(ctx: VerifyContext, target: Address): void {
  const curated = findCuratedToken(ctx.registry, ctx.outcome.token.address);
  if (!curated || curated.symbol !== ctx.outcome.token.symbol || curated.decimals !== ctx.outcome.token.decimals) {
    throw new Refusal(
      `Tier C: ${ctx.outcome.token.symbol} at ${ctx.outcome.token.address} is not on the curated token list, ` +
        'so no balance check can assert the outcome.',
    );
  }
  const recipient = ctx.outcome.recipient;
  if (!isAddress(recipient, { strict: false }) || recipient === zeroAddress) {
    throw new Refusal('The recipient must be your non-zero L1 address.');
  }
  if ([ctx.executor, target, ctx.asset.address, curated.address].some(a => sameAddress(a, recipient))) {
    throw new Refusal('The recipient must be your own address, not a contract in the call.');
  }
}

function findFunction(target: ResolvedTarget, signature: string): AbiFunction {
  let wanted: string;
  try {
    const parsed = parseAbiItem(`function ${signature.replace(/^function\s+/, '')}`);
    if (parsed.type !== 'function') {
      throw new Refusal(`"${signature}" is not a function signature.`);
    }
    wanted = toFunctionSignature(parsed);
  } catch (err) {
    throw err instanceof Refusal ? err : new Refusal(`"${signature}" is not a valid function signature.`);
  }
  const matches = target.abi.filter(
    (item): item is AbiFunction => item.type === 'function' && toFunctionSignature(item) === wanted,
  );
  if (matches.length !== 1) {
    throw new Refusal(`The ABI of the target has no function ${wanted}.`);
  }
  if (target.actions && !target.actions.includes(wanted)) {
    throw new Refusal(`The registry does not allow ${wanted} on this protocol.`);
  }
  const item = matches[0];
  if (item.stateMutability !== 'nonpayable') {
    throw new Refusal(`${wanted} is ${item.stateMutability}. The executor sends no ETH and a read changes nothing.`);
  }
  return item;
}

function coerceArg(param: AbiParameter, value: unknown, fill: Fill): unknown {
  const label = param.name || param.type;
  const arrayMatch = /^(.*)\[(\d*)\]$/.exec(param.type);
  if (arrayMatch) {
    if (!Array.isArray(value)) {
      throw new Refusal(`${label} must be an array.`);
    }
    const inner = { ...param, type: arrayMatch[1] } as AbiParameter;
    return value.map(element => coerceArg(inner, element, fill));
  }
  if (/^u?int\d*$/.test(param.type)) {
    if (value === PLACEHOLDERS.spendable) {
      return fill.spendable;
    }
    if (value === PLACEHOLDERS.deadline) {
      return fill.deadline;
    }
    const text = String(value);
    if (!/^\d+$/.test(text)) {
      throw new Refusal(`${label} must be a non-negative integer in base units, not "${text}".`);
    }
    return BigInt(text);
  }
  if (param.type === 'address') {
    if (value === PLACEHOLDERS.recipient) {
      return getAddress(fill.recipient);
    }
    if (value === PLACEHOLDERS.executor) {
      return getAddress(fill.executor);
    }
    if (typeof value === 'string' && value.startsWith(PLACEHOLDERS.tokenPrefix)) {
      const symbol = value.slice(PLACEHOLDERS.tokenPrefix.length);
      const token = fill.registry.tokens.find(t => t.symbol === symbol);
      if (!token) {
        throw new Refusal(`${symbol} is not on the curated token list.`);
      }
      return getAddress(token.address);
    }
    throw new Refusal(
      `The model wrote the address "${String(value)}" for ${label}. Only placeholders may fill an address.`,
    );
  }
  if (param.type === 'bool') {
    if (value === true || value === 'true') {
      return true;
    }
    if (value === false || value === 'false') {
      return false;
    }
    throw new Refusal(`${label} must be a boolean.`);
  }
  if (/^bytes\d*$/.test(param.type)) {
    if (typeof value !== 'string' || !isHex(value)) {
      throw new Refusal(`${label} must be hex.`);
    }
    return value;
  }
  if (param.type === 'string') {
    return String(value);
  }
  throw new Refusal(`The verifier does not support the type ${param.type} yet.`);
}

function describeAddress(address: Address, ctx: VerifyContext, target: Address): string {
  if (sameAddress(address, ctx.outcome.recipient)) {
    return 'your address';
  }
  if (sameAddress(address, ctx.executor)) {
    return 'the executor';
  }
  if (sameAddress(address, target)) {
    return 'the target contract';
  }
  const token = findCuratedToken(ctx.registry, address);
  return token ? `curated ${token.symbol}` : 'unknown address';
}

function formatValue(param: AbiParameter, value: unknown, ctx: VerifyContext, target: Address): string {
  if (Array.isArray(value)) {
    const inner = { ...param, type: param.type.replace(/\[\d*\]$/, '') } as AbiParameter;
    return `[${value.map(v => formatValue(inner, v, ctx, target)).join(', ')}]`;
  }
  if (param.type === 'address') {
    return `${value as string} (${describeAddress(value as Address, ctx, target)})`;
  }
  return String(value);
}

function asset(amount: bigint, ctx: VerifyContext): string {
  return `${formatUnits(amount, ctx.asset.decimals)} ${ctx.asset.symbol}`;
}

/** Encodes the proposal against the target's ABI, decodes it again, and renders it. Throws `Refusal`. */
function encodeProposal(
  proposal: CallProposal,
  ctx: VerifyContext,
  target: ResolvedTarget,
  maxSpend: bigint,
): { callData: Hex; lines: string[] } {
  const item = findFunction(target, proposal.functionSignature);
  if (proposal.args.length !== item.inputs.length) {
    throw new Refusal(`${item.name} takes ${item.inputs.length} arguments, not ${proposal.args.length}.`);
  }
  const fill: Fill = {
    recipient: ctx.outcome.recipient,
    executor: ctx.executor,
    spendable: maxSpend,
    deadline: ctx.deadline,
    registry: ctx.registry,
  };
  const args = item.inputs.map((input, i) => coerceArg(input, proposal.args[i], fill));
  const callData = encodeFunctionData({ abi: [item], functionName: item.name, args } as any);
  const decoded = decodeFunctionData({ abi: [item], data: callData });
  return {
    callData,
    lines: [
      `Tier ${target.tier} contract: ${target.address} (${target.origin})`,
      `Function: ${toFunctionSignature(item)}`,
      ...item.inputs.map(
        (input, i) =>
          `  ${input.name || `arg${i}`} (${input.type}) = ${formatValue(input, decoded.args?.[i], ctx, target.address)}`,
      ),
    ],
  };
}

async function balanceOf(client: SimulationClient, token: Address, account: Address): Promise<bigint> {
  if (token === zeroAddress) {
    return await client.getBalance({ address: account });
  }
  return await client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account] });
}

function describeRevert(data: Hex, targetAbi: Abi): string {
  try {
    const outer = decodeErrorResult({ abi: CallExecutorAbi, data });
    if (outer.errorName === 'CallExecutor__TargetReverted') {
      const inner = outer.args[0] as Hex;
      if (inner === '0x') {
        return 'the target reverted with no reason';
      }
      try {
        const decoded = decodeErrorResult({ abi: targetAbi, data: inner });
        return `the target reverted with ${decoded.errorName}(${(decoded.args ?? []).join(', ')})`;
      } catch {
        return `the target reverted with ${inner.slice(0, 74)}`;
      }
    }
    return `${outer.errorName}(${(outer.args ?? []).join(', ')})`;
  } catch {
    return data === '0x' ? 'no reason' : data.slice(0, 74);
  }
}

/**
 * Runs `CallExecutor.execute` as the portal would, on an anvil chain, and reverts every change afterwards. The portal
 * must hold `executorAmount` of its asset, as a real portal does on a mainnet fork. The result is advice only: a
 * target can behave one way here and another way at execution.
 */
export async function simulateExecute(client: SimulationClient, args: SimulateExecuteArgs): Promise<SimulationResult> {
  const snapshot = await client.snapshot();
  const portal = await client.readContract({ address: args.executor, abi: CallExecutorAbi, functionName: 'PORTAL' });
  const assetAddress = await client.readContract({
    address: args.executor,
    abi: CallExecutorAbi,
    functionName: 'ASSET',
  });
  const checks = args.payload.outputChecks;
  try {
    const before = await Promise.all(checks.map(c => balanceOf(client, c.token, c.account)));
    if ((await balanceOf(client, assetAddress, portal)) < args.executorAmount) {
      return {
        status: 'reverted',
        detail: 'the portal holds too little for the simulation',
        deltas: [],
        strandedTokens: [],
      };
    }

    await client.impersonateAccount({ address: portal });
    await client.setBalance({ address: portal, value: 10n ** 18n });
    const fund = await client.request({
      method: 'eth_sendTransaction',
      params: [
        {
          from: portal,
          to: assetAddress,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'transfer',
            args: [args.executor, args.executorAmount],
          }),
        },
      ],
    });
    await client.waitForTransactionReceipt({ hash: fund });

    const data = executeCalldata(args);
    try {
      await client.call({ account: portal, to: args.executor, data, gas: SIMULATION_GAS });
    } catch (err) {
      const revert =
        err instanceof BaseError
          ? err.walk(e => e instanceof ContractFunctionRevertedError || 'data' in (e as any))
          : undefined;
      const revertData = (revert as any)?.data;
      const detail =
        typeof revertData === 'string' ? describeRevert(revertData as Hex, args.targetAbi ?? []) : String(err);
      return { status: 'reverted', detail: `execute reverts: ${detail}`, deltas: [], strandedTokens: [] };
    }
    const hash = await client.request({
      method: 'eth_sendTransaction',
      params: [{ from: portal, to: args.executor, data, gas: `0x${SIMULATION_GAS.toString(16)}` }],
    });
    const receipt = await client.waitForTransactionReceipt({ hash });

    const after = await Promise.all(checks.map(c => balanceOf(client, c.token, c.account)));
    const deltas = after.map((value, i) => (value > before[i] ? value - before[i] : 0n));

    return outcomeOf(receipt.logs, { ...args, assetAddress, deltas, gasUsed: receipt.gasUsed });
  } finally {
    await client.stopImpersonatingAccount({ address: portal }).catch(() => {});
    await client.revert({ id: snapshot });
  }
}

/** Reads the outcome of an `execute` from its logs. */
function outcomeOf(
  logs: Log[],
  args: SimulateExecuteArgs & { assetAddress: Address; deltas: bigint[]; gasUsed: bigint },
): SimulationResult {
  const { deltas, gasUsed } = args;
  const net = new Map<string, bigint>();
  for (const log of parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs })) {
    const token = getAddress(log.address);
    if (sameAddress(log.args.to, args.executor)) {
      net.set(token, (net.get(token) ?? 0n) + log.args.value);
    }
    if (sameAddress(log.args.from, args.executor)) {
      net.set(token, (net.get(token) ?? 0n) - log.args.value);
    }
  }
  const strandedTokens = [...net.entries()]
    .filter(([token, value]) => value > 0n && !sameAddress(token, args.assetAddress))
    .map(([token]) => token as Address);

  const events = parseEventLogs({ abi: CallExecutorAbi, logs });
  const settled = events.find(e => e.eventName === 'CallSettled');
  const fellBack = events.find(e => e.eventName === 'FellBack');
  if (settled && settled.eventName === 'CallSettled') {
    return {
      status: 'settled',
      detail: 'the call settles',
      deltas,
      spent: settled.args.spent,
      leftover: settled.args.leftover,
      gasUsed,
      strandedTokens,
    };
  }
  if (fellBack && fellBack.eventName === 'FellBack') {
    const reasons = [
      'the payload is invalid',
      'the flow is not a withdrawal',
      'the deadline passed',
      'the call failed',
    ];
    const why = reasons[fellBack.args.reason] ?? 'unknown';
    const detail =
      fellBack.args.revertData === '0x'
        ? why
        : `${why}: ${describeRevert(fellBack.args.revertData, args.targetAbi ?? [])}`;
    return { status: 'fell-back', detail, deltas, gasUsed, strandedTokens };
  }
  return { status: 'reverted', detail: 'execute emitted no outcome', deltas, strandedTokens };
}

function executeCalldata(args: SimulateExecuteArgs): Hex {
  return encodeFunctionData({
    abi: CallExecutorAbi,
    functionName: 'execute',
    args: [
      0,
      args.executorAmount,
      encodeCallPayload(args.payload),
      encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [SIMULATION_TIP_RECIPIENT, zeroAddress]),
    ],
  });
}

/** The simulation on an anvil chain, with snapshots and impersonation. Use it on a private fork only. */
export function anvilSimulation(client: SimulationClient): SimulateExecute {
  return args => simulateExecute(client, args);
}

/**
 * The simulation through `eth_simulateV1`, which changes no chain state, so it is safe on a shared chain. In one
 * simulated block, the portal transfers `executorAmount` to the executor and calls `execute`, and then the block reads
 * the balance of each output check.
 */
export function rpcSimulation(
  client: Pick<PublicClient, 'readContract' | 'getBalance' | 'simulateBlocks'>,
): SimulateExecute {
  return async args => {
    const read = (functionName: 'PORTAL' | 'ASSET') =>
      client.readContract({ address: args.executor, abi: CallExecutorAbi, functionName });
    const [portal, assetAddress] = await Promise.all([read('PORTAL'), read('ASSET')]);
    const checks = args.payload.outputChecks;
    const before = await Promise.all(checks.map(c => readBalance(client, c.token, c.account)));
    if ((await readBalance(client, assetAddress, portal)) < args.executorAmount) {
      return {
        status: 'reverted',
        detail: 'the portal holds too little for the simulation',
        deltas: [],
        strandedTokens: [],
      };
    }
    const balanceCall = (token: Address, account: Address) =>
      token === zeroAddress
        ? { to: BALANCE_READER, data: encodeAbiParameters([{ type: 'address' }], [account]) }
        : { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [account] }) };
    const [block] = await client.simulateBlocks({
      blocks: [
        {
          stateOverrides: [
            { address: portal, balance: 10n ** 18n },
            { address: BALANCE_READER, code: BALANCE_READER_CODE },
          ],
          calls: [
            {
              from: portal,
              to: assetAddress,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: 'transfer',
                args: [args.executor, args.executorAmount],
              }),
            },
            { from: portal, to: args.executor, data: executeCalldata(args), gas: SIMULATION_GAS },
            ...checks.map(c => ({ from: portal, ...balanceCall(c.token, c.account) })),
          ],
        },
      ],
      validation: false,
    } as any);
    const [fund, execute, ...reads] = block.calls as any[];
    if (fund.status !== 'success') {
      return { status: 'reverted', detail: 'the portal cannot fund the executor', deltas: [], strandedTokens: [] };
    }
    if (execute.status !== 'success') {
      const data = execute.data as Hex | undefined;
      const detail =
        data && data !== '0x' ? describeRevert(data, args.targetAbi ?? []) : String(execute.error ?? 'no reason');
      return { status: 'reverted', detail: `execute reverts: ${detail}`, deltas: [], strandedTokens: [] };
    }
    const after = reads.map(r => (r.status === 'success' ? BigInt(r.data) : 0n));
    const deltas = after.map((value, i) => (value > before[i] ? value - before[i] : 0n));
    return outcomeOf(execute.logs as Log[], { ...args, assetAddress, deltas, gasUsed: execute.gasUsed });
  };
}

async function readBalance(
  client: Pick<PublicClient, 'readContract' | 'getBalance'>,
  token: Address,
  account: Address,
): Promise<bigint> {
  if (token === zeroAddress) {
    return await client.getBalance({ address: account });
  }
  return await client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account] });
}

/**
 * Checks a model proposal without trusting the model. It resolves the target from the registry or from the contract
 * the user named, fills every address and the amount from user-confirmed inputs, encodes the call, and simulates
 * `execute`. The single output check comes from the user's confirmed outcome. The simulation only advises: the
 * on-chain check protects the funds when the target changes its behavior after the check.
 */
export async function verifyProposal(
  simulate: SimulateExecute,
  proposal: CallProposal,
  ctx: VerifyContext,
): Promise<Verdict> {
  const review: string[] = [];
  let tier: TargetTier | undefined;
  const refuse = (problem: string, simulation?: SimulationResult): Verdict => ({
    approved: false,
    tier,
    problems: [problem],
    review,
    simulation,
  });

  const maxSpend = ctx.executorAmount - ctx.relayerTip;
  let target: ResolvedTarget;
  let callData: Hex;
  try {
    target = resolveTarget(proposal, ctx);
    tier = target.tier;
    assertAssertableOutcome(ctx, target.address);
  } catch (err) {
    if (err instanceof Refusal) {
      if (err.message.startsWith('Tier C')) {
        tier = 'C';
      }
      return refuse(err.message);
    }
    throw err;
  }
  try {
    const encoded = encodeProposal(proposal, ctx, target, maxSpend);
    callData = encoded.callData;
    review.push(...encoded.lines);
  } catch (err) {
    if (err instanceof Refusal) {
      return refuse(err.message);
    }
    throw err;
  }

  const outputCheck = (minDelta: bigint): OutputCheck[] => [
    { token: getAddress(ctx.outcome.token.address), account: getAddress(ctx.outcome.recipient), minDelta },
  ];
  const base: Omit<CallPayload, 'outputChecks'> = {
    target: target.address,
    callData,
    maxSpend,
    relayerTip: ctx.relayerTip,
    fallbackRelayerTip: ctx.fallbackRelayerTip,
    fallbackRecipientCommitment: ctx.fallbackRecipientCommitment,
    postFreezeFallbackRecipient: ctx.postFreezeFallbackRecipient,
    deadline: ctx.deadline,
    minGas: ctx.minGas,
  };
  try {
    assertCallPayload({ ...base, outputChecks: outputCheck(0n) }, ctx.executorAmount);
  } catch (err) {
    return refuse((err as Error).message);
  }

  const sim = { executor: ctx.executor, executorAmount: ctx.executorAmount, targetAbi: target.abi };
  const probe = await simulate({ ...sim, payload: { ...base, outputChecks: outputCheck(0n) } });
  if (probe.status !== 'settled') {
    return refuse(`The simulation does not settle: ${probe.detail}.`, probe);
  }
  if (probe.strandedTokens.length > 0) {
    return refuse(`The call leaves ${probe.strandedTokens.join(', ')} in the executor.`, probe);
  }

  const { symbol, decimals } = ctx.outcome.token;
  const observed = probe.deltas[0];
  if (observed === 0n) {
    return refuse(`The simulated call gives you no ${symbol}.`, probe);
  }
  if (ctx.outcome.minOut !== undefined && ctx.outcome.minOut > observed) {
    return refuse(
      `You asked for at least ${formatUnits(ctx.outcome.minOut, decimals)} ${symbol}, ` +
        `but the simulation gives ${formatUnits(observed, decimals)}.`,
      probe,
    );
  }
  const minOut = ctx.outcome.minOut ?? (observed * (BPS - (ctx.slippageBps ?? DEFAULT_SLIPPAGE_BPS))) / BPS;

  const payload: CallPayload = { ...base, outputChecks: outputCheck(minOut) };
  const final = await simulate({ ...sim, payload });
  if (final.status !== 'settled') {
    return refuse(`The final payload does not settle in simulation: ${final.detail}.`, final);
  }

  if (tier === 'B') {
    review.push(
      'WARNING: UNVERIFIED CONTRACT. It is not in the curated registry, and it can change its behavior after this ' +
        `check. Only the on-chain output check protects you: if you do not get the minimum ${symbol}, ` +
        'your funds return to your Oxide balance.',
    );
  }
  review.push(
    `Spends at most ${asset(maxSpend, ctx)} of the ${asset(ctx.executorAmount, ctx)} that the withdrawal releases ` +
      `(simulated spend: ${asset(final.spent ?? 0n, ctx)}). The relayer tip is ${asset(ctx.relayerTip, ctx)}.`,
    `You get at least ${formatUnits(minOut, decimals)} ${symbol} (curated ${getAddress(ctx.outcome.token.address)}) ` +
      `at ${ctx.outcome.recipient}. The executor enforces this on chain. Simulated: ${formatUnits(observed, decimals)}.`,
    `Unspent ${ctx.asset.symbol} returns to your Oxide balance.`,
    `If the check fails, the call fails, or it has not run by ${new Date(Number(ctx.deadline) * 1000).toISOString()}, ` +
      `${asset(ctx.executorAmount - ctx.fallbackRelayerTip - (ctx.fpcFundingCut ?? 0n), ctx)} returns to your Oxide balance.`,
    `Model explanation (not verified): ${proposal.explanation || '(none)'}`,
  );
  return { approved: true, tier, problems: [], review, payload, simulation: final };
}
