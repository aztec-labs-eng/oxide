import {
  type AbiParameter,
  type Address,
  type Hex,
  encodeAbiParameters,
  encodePacked,
  getAddress,
  isAddress,
  isHex,
  zeroAddress,
} from 'viem';

import { PLACEHOLDERS } from './planner.js';
import { type Registry, type RegistryProtocol, findCuratedToken } from './registry.js';

/** The Uniswap v3 fee tiers, in hundredths of a basis point. A `$V3_PATH` may use only these. */
export const V3_FEE_TIERS = [100, 500, 3000, 10000] as const;

/** Thrown for a proposal that the wallet refuses. Its message goes to the review. */
export class Refusal extends Error {}

/** What the wallet fills in place of the placeholders. None of it comes from the model. */
export interface Fill {
  recipient: Address;
  executor: Address;
  spendable: bigint;
  deadline: bigint;
  registry: Registry;
  /** The Tier A protocol of the call. A Tier B call has none, so it cannot use protocol data or encodings. */
  protocol?: RegistryProtocol;
  /** The values of the protocol's `requestData` for this request. */
  requestData?: Record<string, unknown>;
  /** What each `bytes` value that the wallet built means, for the review. */
  built: Map<string, string>;
}

function tokenBySymbol(symbol: string, fill: Fill): Address {
  const token = fill.registry.tokens.find(t => t.symbol === symbol);
  if (!token) {
    throw new Refusal(`${symbol} is not on the curated token list.`);
  }
  return getAddress(token.address);
}

function protocolEntry<T>(kind: string, table: Record<string, T> | undefined, name: string, fill: Fill): T {
  if (!fill.protocol) {
    throw new Refusal(`Only a curated protocol has ${kind}. "${name}" is not available here.`);
  }
  if (!table || !Object.hasOwn(table, name)) {
    throw new Refusal(`${fill.protocol.name} has no ${kind} "${name}".`);
  }
  return table[name];
}

/** Encodes `$V3_PATH:<SYMBOL>,<fee>,<SYMBOL>,...` as a packed Uniswap v3 path of curated tokens. */
function v3Path(spec: string, fill: Fill): Hex {
  const parts = spec.split(',').map(part => part.trim());
  if (parts.length < 3 || parts.length % 2 === 0) {
    throw new Refusal(`"${spec}" is not a v3 path. Write <SYMBOL>,<fee>,<SYMBOL> with one or more hops.`);
  }
  const types: ('address' | 'uint24')[] = [];
  const values: (Address | number)[] = [];
  parts.forEach((part, i) => {
    if (i % 2 === 0) {
      types.push('address');
      values.push(tokenBySymbol(part, fill));
      return;
    }
    const fee = Number(part);
    if (!(V3_FEE_TIERS as readonly number[]).includes(fee)) {
      throw new Refusal(`${part} is not a Uniswap v3 fee tier (${V3_FEE_TIERS.join(', ')}).`);
    }
    types.push('uint24');
    values.push(fee);
  });
  const path = encodePacked(types, values);
  const hops = parts.map((part, i) => (i % 2 === 0 ? part : `${Number(part) / 10_000}%`)).join(' -> ');
  fill.built.set(path.toLowerCase(), `v3 path built by the wallet: ${hops}`);
  return path;
}

/** Packs `$COMMANDS:<name>,<name>,...` as one byte for each command, from the protocol's command codes. */
function commandBytes(spec: string, fill: Fill): Hex {
  const names = spec.split(',').map(name => name.trim());
  const codes = names.map(name => protocolEntry('command', fill.protocol?.commands, name, fill));
  const commands = encodePacked(
    codes.map(() => 'uint8'),
    codes,
  );
  fill.built.set(commands.toLowerCase(), `commands built by the wallet: ${names.join(', ')}`);
  return commands;
}

/** Encodes `{"$encode": "<name>", "args": [...]}` against a curated encoding, with every placeholder rule inside. */
function encodedBytes(value: { $encode: unknown; args?: unknown }, fill: Fill): Hex {
  const name = String(value.$encode);
  const params = protocolEntry('encoding', fill.protocol?.encodings, name, fill);
  const inputs = value.args;
  if (!Array.isArray(inputs) || inputs.length !== params.length) {
    throw new Refusal(`The encoding ${name} takes ${params.length} arguments.`);
  }
  const args = params.map((param, i) => coerceArg(param, inputs[i], fill));
  const encoded = encodeAbiParameters(params, args);
  fill.built.set(encoded.toLowerCase(), `${name} encoded by the wallet`);
  return encoded;
}

function isEncodeRequest(value: unknown): value is { $encode: unknown; args?: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && '$encode' in value;
}

/**
 * Fills one argument from a model proposal. Placeholders become wallet values, literal integers and booleans pass,
 * and anything that could carry an address the model chose is refused: a literal address, and any hex for a `bytes`
 * argument. The wallet builds every non-empty `bytes` value itself.
 */
export function coerceArg(param: AbiParameter, value: unknown, fill: Fill): unknown {
  const label = param.name || param.type;
  if (typeof value === 'string' && value.startsWith(PLACEHOLDERS.dataPrefix)) {
    const name = value.slice(PLACEHOLDERS.dataPrefix.length);
    const data = fill.protocol?.requestData?.includes(name)
      ? protocolEntry('request data', fill.requestData, name, fill)
      : protocolEntry('data', fill.protocol?.data, name, fill);
    if (typeof data === 'string' && isHex(data)) {
      fill.built.set(data.toLowerCase(), `curated data ${name}`);
    }
    return data;
  }
  const arrayMatch = /^(.*)\[(\d*)\]$/.exec(param.type);
  if (arrayMatch) {
    if (!Array.isArray(value)) {
      throw new Refusal(`${label} must be an array.`);
    }
    const inner = { ...param, type: arrayMatch[1] } as AbiParameter;
    return value.map(element => coerceArg(inner, element, fill));
  }
  if (param.type === 'tuple' && 'components' in param) {
    return coerceTuple(param, value, fill);
  }
  const intMatch = /^(u?)int(\d*)$/.exec(param.type);
  if (intMatch) {
    if (value === PLACEHOLDERS.spendable) {
      return fill.spendable;
    }
    if (value === PLACEHOLDERS.deadline) {
      return fill.deadline;
    }
    const signed = intMatch[1] === '';
    const text = String(value);
    if (!(signed ? /^-?\d+$/ : /^\d+$/).test(text)) {
      throw new Refusal(`${label} must be ${signed ? 'an' : 'a non-negative'} integer in base units, not "${text}".`);
    }
    const bits = BigInt(intMatch[2] || 256);
    const parsed = BigInt(text);
    const [min, max] = signed ? [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n] : [0n, (1n << bits) - 1n];
    if (parsed < min || parsed > max) {
      throw new Refusal(`${label} (${param.type}) must be between ${min} and ${max}, not ${text}.`);
    }
    return parsed;
  }
  if (param.type === 'address') {
    if (value === PLACEHOLDERS.recipient) {
      return getAddress(fill.recipient);
    }
    if (value === PLACEHOLDERS.executor) {
      return getAddress(fill.executor);
    }
    if (value === PLACEHOLDERS.none) {
      return zeroAddress;
    }
    if (typeof value === 'string' && value.startsWith(PLACEHOLDERS.tokenPrefix)) {
      return tokenBySymbol(value.slice(PLACEHOLDERS.tokenPrefix.length), fill);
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
  if (param.type === 'bytes') {
    if (value === '0x') {
      return '0x';
    }
    if (typeof value === 'string' && value.startsWith(PLACEHOLDERS.v3PathPrefix)) {
      return v3Path(value.slice(PLACEHOLDERS.v3PathPrefix.length), fill);
    }
    if (typeof value === 'string' && value.startsWith(PLACEHOLDERS.commandsPrefix)) {
      return commandBytes(value.slice(PLACEHOLDERS.commandsPrefix.length), fill);
    }
    if (isEncodeRequest(value)) {
      return encodedBytes(value, fill);
    }
  }
  if (/^bytes\d*$/.test(param.type)) {
    throw new Refusal(
      `The model wrote ${isHex(value) ? 'hex' : JSON.stringify(value)} for ${label} (${param.type}). ` +
        'Bytes can hide an address, so the wallet builds every bytes value.',
    );
  }
  if (param.type === 'string') {
    return String(value);
  }
  throw new Refusal(`The verifier does not support the type ${param.type} yet.`);
}

/** Fills a tuple from a JSON object keyed by field name, or from an array in field order. */
function coerceTuple(param: AbiParameter & { components: readonly AbiParameter[] }, value: unknown, fill: Fill) {
  const label = param.name || 'tuple';
  const fields = param.components;
  const named = fields.every(field => field.name);
  let values: unknown[];
  if (Array.isArray(value)) {
    values = value;
  } else if (typeof value === 'object' && value !== null && named) {
    const extra = Object.keys(value).filter(key => !fields.some(field => field.name === key));
    if (extra.length > 0) {
      throw new Refusal(`${label} has no field ${extra.join(', ')}.`);
    }
    values = fields.map(field => (value as Record<string, unknown>)[field.name!]);
  } else {
    throw new Refusal(`${label} must be an object with the fields ${fields.map(f => f.name).join(', ')}.`);
  }
  if (values.length !== fields.length || values.some(v => v === undefined)) {
    throw new Refusal(`${label} needs the fields ${fields.map(f => f.name || f.type).join(', ')}.`);
  }
  const coerced = fields.map((field, i) => coerceArg(field, values[i], fill));
  return named ? Object.fromEntries(fields.map((field, i) => [field.name, coerced[i]])) : coerced;
}

/** The context the review needs to name an address. */
export interface DescribeContext {
  recipient: Address;
  executor: Address;
  target: Address;
  registry: Registry;
  built: Map<string, string>;
}

function sameAddress(a: string, b: string): boolean {
  return isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && getAddress(a) === getAddress(b);
}

function describeAddress(address: Address, ctx: DescribeContext): string {
  if (sameAddress(address, ctx.recipient)) {
    return 'your address';
  }
  if (sameAddress(address, ctx.executor)) {
    return 'the executor';
  }
  if (sameAddress(address, ctx.target)) {
    return 'the target contract';
  }
  if (address === zeroAddress) {
    return 'zero address';
  }
  const token = findCuratedToken(ctx.registry, address);
  return token ? `curated ${token.symbol}` : 'unknown address';
}

/** Renders a decoded argument for the review. */
export function formatValue(param: AbiParameter, value: unknown, ctx: DescribeContext): string {
  if (param.type === 'tuple' && 'components' in param) {
    const fields = param.components.map((field, i) => {
      const fieldValue = Array.isArray(value) ? value[i] : (value as Record<string, unknown>)[field.name!];
      return `${field.name || i}: ${formatValue(field, fieldValue, ctx)}`;
    });
    return `{ ${fields.join(', ')} }`;
  }
  if (Array.isArray(value)) {
    const inner = { ...param, type: param.type.replace(/\[\d*\]$/, '') } as AbiParameter;
    return `[${value.map(v => formatValue(inner, v, ctx)).join(', ')}]`;
  }
  if (param.type === 'address') {
    return `${value as string} (${describeAddress(value as Address, ctx)})`;
  }
  if (/^bytes\d*$/.test(param.type) && typeof value === 'string') {
    const built = ctx.built.get(value.toLowerCase());
    return built ? `${value} (${built})` : value;
  }
  return String(value);
}
