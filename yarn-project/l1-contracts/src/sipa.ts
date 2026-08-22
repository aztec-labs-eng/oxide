import {
  type Address,
  type Hex,
  type PublicClient,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
} from 'viem';

import type { DomainAuthArg } from './account_registry.js';
import { SIPAAbi } from './artifacts.js';

/** Inputs for `SIPA.sweep(token, relayer, subsidyManager)`. */
export interface SweepArgs {
  token: Address;
  /** Address credited the pool's tip. */
  relayer: Address;
  subsidyManager: Address;
}

/** `SIPA.sweep(...)` calldata that drains the SIPA's token balance into the pool. */
export function encodeSweep(args: SweepArgs): Hex {
  return encodeFunctionData({
    abi: SIPAAbi,
    functionName: 'sweep',
    args: [args.token, args.relayer, args.subsidyManager],
  });
}

/**
 * A `DomainAuth` / `FeeWaiver` calldata struct — nonce, deadline, and a secp256k1 signature. An empty `signature`
 * on a `FeeWaiver` reads as "no waiver": the registration pays the fee.
 */
export type SweepSigStruct = DomainAuthArg;

/** The empty `FeeWaiver` the registry reads as "no waiver". */
export const EMPTY_FEE_WAIVER: SweepSigStruct = { nonce: 0n, deadline: 0n, signature: '0x' };

/**
 * Inputs for the registration `SIPA.sweep` overload
 * `sweep(token, relayer, subsidyManager, registrationData, consentSig, domainAuth, feeWaiver)`. The registry
 * re-verifies every field, so a wrong argument only wastes gas.
 */
export interface RegistrationSweepArgs extends SweepArgs {
  /** ABI-encoded `RegistrationRecord`; must hash to the SIPA's `registration` arg. */
  registrationData: Hex;
  /** Owner bootstrap-key signature over the consent digest. */
  consentSig: Hex;
  /** The NameClaim the domain owner signed. */
  domainAuth: SweepSigStruct;
  /** Optional operator fee waiver; {@link EMPTY_FEE_WAIVER} for a paid registration. */
  feeWaiver?: SweepSigStruct;
}

/** The registration `SIPA.sweep(...)` calldata: registers the name, pays the fee, then forwards the remainder. */
export function encodeRegistrationSweep(args: RegistrationSweepArgs): Hex {
  return encodeFunctionData({
    abi: SIPAAbi,
    functionName: 'sweep',
    args: [
      args.token,
      args.relayer,
      args.subsidyManager,
      args.registrationData,
      args.consentSig,
      args.domainAuth,
      args.feeWaiver ?? EMPTY_FEE_WAIVER,
    ],
  } as never);
}

/** The four registration sweep arguments a relayer cannot derive from the plain SIPA fields. */
export interface RegistrationSweepPayload {
  registrationData: Hex;
  consentSig: Hex;
  domainAuth: SweepSigStruct;
  feeWaiver: SweepSigStruct;
}

/**
 * The `abi.encode` layout that carries a {@link RegistrationSweepPayload} from the L2 broadcast to the relayer —
 * the trailing four parameters of the registration `sweep`, minus `token`/`relayer`/`subsidyManager`, which the
 * relayer fills at sweep time. Encoding through the same ABI the sweep uses keeps the round-trip unambiguous.
 */
const REGISTRATION_SWEEP_PAYLOAD_ABI = [
  { type: 'bytes' },
  { type: 'bytes' },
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
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'signature', type: 'bytes' },
    ],
  },
] as const;

/** Pack the four registration sweep arguments into the transport blob the broadcast carries. */
export function encodeRegistrationSweepPayload(payload: RegistrationSweepPayload): Hex {
  return encodeAbiParameters(REGISTRATION_SWEEP_PAYLOAD_ABI, [
    payload.registrationData,
    payload.consentSig,
    payload.domainAuth,
    payload.feeWaiver,
  ]);
}

/** Inverse of {@link encodeRegistrationSweepPayload}: recover the four sweep arguments from the transport blob. */
export function decodeRegistrationSweepPayload(data: Hex): RegistrationSweepPayload {
  const [registrationData, consentSig, domainAuth, feeWaiver] = decodeAbiParameters(
    REGISTRATION_SWEEP_PAYLOAD_ABI,
    data,
  );
  return { registrationData, consentSig, domainAuth, feeWaiver };
}

/** Read a deployed SIPA's `swept` flag: true once a non-resweepable SIPA has been swept. */
export async function readSipaSwept(publicClient: PublicClient, sipa: Address): Promise<boolean> {
  return await publicClient.readContract({ address: sipa, abi: SIPAAbi, functionName: 'swept' });
}

/** A SIPA `Sweep(index, amount)` event. `index` is the L1→L2 inbox leaf; `amount` is the L2-credited amount. */
export interface SweepEvent {
  index: bigint;
  amount: bigint;
  blockNumber: bigint;
}

/** Read a SIPA's `Sweep` events from `fromBlock` on. */
export async function getSipaSweeps(
  publicClient: PublicClient,
  sipa: Address,
  fromBlock: bigint | 'earliest' = 'earliest',
): Promise<SweepEvent[]> {
  const logs = await publicClient.getContractEvents({
    address: sipa,
    abi: SIPAAbi,
    eventName: 'Sweep',
    fromBlock,
    toBlock: 'latest',
  });
  return logs.map(log => ({ index: log.args.index!, amount: log.args.amount!, blockNumber: log.blockNumber! }));
}
