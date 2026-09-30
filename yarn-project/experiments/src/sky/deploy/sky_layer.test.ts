/**
 * The Sky layer against a real chain. Three claims carry the release:
 *
 *   1. Every contract lands on the address the label was written with.
 *   2. The runtime code hash the label carries is the hash the chain later reports. This is the delicate one,
 *      because the escrow factory keeps the address of the implementation it creates as an immutable, so the code
 *      hash can only be simulated by a `CREATE2` from the deployer's own address.
 *   3. The layer can be deployed before the pipeline applies anything, so one pipeline `apply` finishes the label.
 *      The sUSDS portal's constructor stores the three refund verifier addresses and calls nothing on them, so
 *      this test gives it three addresses that hold no code and deploys the layer anyway.
 *
 * A portal's constructor asks the Aztec registry for the rollup of its version, and then asks that rollup for its
 * inbox and its outbox. A real registry and a real rollup are a whole L1 deployment, and the `MockRegistry` and
 * `MockRollup` of the solidity tests have no TypeScript bindings, so this test deploys a nine-byte stand-in that
 * answers every call with its own address. It is registry, rollup, inbox and outbox at once, which is all the
 * constructor needs, and it stands in for the FPC funder of the DAI deployment too. The DAI portal is a real
 * `OxidePortal` built against that stand-in.
 */
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import { startAnvil } from '@aztec/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import { MockSUsdsAbi } from '@oxide/l1-contracts/abis/MockSUsds.js';
import { MockV3AggregatorAbi, MockV3AggregatorBytecode } from '@oxide/l1-contracts/abis/MockV3Aggregator.js';
import { MultiPortalProofSubmitterAbi } from '@oxide/l1-contracts/abis/MultiPortalProofSubmitter.js';
import { OxidePortalAbi, OxidePortalBytecode } from '@oxide/l1-contracts/abis/OxidePortal.js';
import { SkyEscrowAbi } from '@oxide/l1-contracts/abis/SkyEscrow.js';
import { SkyEscrowFactoryAbi } from '@oxide/l1-contracts/abis/SkyEscrowFactory.js';
import { WithdrawalSubsidyAbi } from '@oxide/l1-contracts/abis/WithdrawalSubsidy.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { type Address, type Hex, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { deploySkyLayer, predictSkyLayer, readSkyLayerCodeHashes, verifySkyLayer } from './sky_layer.js';
import type { SkyLayerInputs, SkyLayerMap, SkyLayerSnapshot } from './sky_layer.js';

/** Anvil's first dev account, funded at genesis. */
const ACCOUNT = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const ANVIL_CHAIN_ID = 31337n;
const ROLLUP_VERSION = 7n;
const TIMEOUT = 180_000;

/**
 * A contract that answers every call with its own address: ADDRESS, PUSH1 0, MSTORE, PUSH1 32, PUSH1 0, RETURN.
 * Its deploy code is the standard eleven-byte copy-and-return prefix in front of those nine bytes.
 */
const SELF_ADDRESS_RUNTIME = '3060005260206000f3';
const SELF_ADDRESS_INITCODE: Hex = `0x600980600b6000396000f3${SELF_ADDRESS_RUNTIME}`;

/** The three refund verifiers the pipeline builds later. Nothing of the layer may call them. */
const VERIFIERS = {
  frozenNotes: '0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
  frozenDeposit: '0xa2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2',
  unprocessedDeposit: '0xa3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3',
} as const;

const CERT_MANAGER = '0x7777777777777777777777777777777777777777';
const NITRO_VALIDATOR = '0x8888888888888888888888888888888888888888';

describe('the Sky layer against anvil', () => {
  let stopAnvil: () => Promise<void>;
  let client: ExtendedViemWalletClient;
  let inputs: SkyLayerInputs;
  let simulated: SkyLayerMap<Hex>;
  let snapshot: SkyLayerSnapshot;

  beforeAll(async () => {
    const { rpcUrl, stop } = await startAnvil({ port: 0 });
    stopAnvil = stop;
    client = createExtendedL1Client([rpcUrl], ACCOUNT, foundry);
    const deploy = async (abi: any, bytecode: `0x${string}`, args: readonly unknown[]) =>
      (await deployL1Contract(client, abi, bytecode, args)).address.toString() as Address;

    const owner = ACCOUNT.address;
    const dai = await deploy(TestERC20Abi, TestERC20Bytecode, ['DAI', 'DAI', owner]);
    const priceFeed = await deploy(MockV3AggregatorAbi, MockV3AggregatorBytecode, [8, 300_000_000_000n]);
    const hash = await client.sendTransaction({ data: SELF_ADDRESS_INITCODE } as never);
    const registry = (await client.waitForTransactionReceipt({ hash })).contractAddress as Address;
    const daiPortal = await deploy(OxidePortalAbi, OxidePortalBytecode, [
      owner,
      { funder: registry, cut: 500_000_000_000_000_000n },
      CERT_MANAGER,
      NITRO_VALIDATOR,
      dai,
      registry,
      ROLLUP_VERSION,
      VERIFIERS,
      1_000_000_000_000_000_000n,
      500_000_000_000_000_000_000_000n,
    ]);

    inputs = {
      chainId: ANVIL_CHAIN_ID,
      dai,
      daiPortal,
      // The DAI deployment's funder. The stand-in answers FEE_ASSET, FEE_JUICE_PORTAL, L2_BENEFICIARY and
      // TESTNET_TOKEN, which is what the label binds it on.
      fpcFunder: registry,
      rate: 900_000_000_000_000_000n,
      globalLimit: 450_000_000_000_000_000_000_000n,
      owner,
      registry,
      // The stand-in answers every call with its own address, so it is the registry, the rollup, the inbox and the
      // outbox at once, which is what the portal constructors need.
      rollup: registry,
      rollupVersion: ROLLUP_VERSION,
      certManager: CERT_MANAGER,
      nitroValidator: NITRO_VALIDATOR,
      verifiers: VERIFIERS,
      priceFeed,
      saltNamespace: 'test/sky-1',
    };
    // Read before anything of the layer is on chain, which is when an operator runs `sky label`.
    simulated = await readSkyLayerCodeHashes(client, predictSkyLayer(inputs));
    snapshot = await deploySkyLayer(client, inputs);
  }, TIMEOUT);

  afterAll(async () => {
    await stopAnvil?.();
  });

  it(
    'deploys with nothing of the pipeline applied: the refund verifiers hold no code',
    async () => {
      for (const verifier of Object.values(VERIFIERS)) {
        await expect(client.getCode({ address: verifier })).resolves.toBeUndefined();
      }
      const onChain = await client.readContract({
        address: snapshot.prediction.addresses.sUsdsPortal,
        abi: OxidePortalAbi,
        functionName: 'FROZEN_NOTES_REFUND_VERIFIER',
      });
      expect(onChain.toLowerCase()).toBe(VERIFIERS.frozenNotes);
    },
    TIMEOUT,
  );

  it(
    'builds only what the pipeline cannot, and lands each contract on its predicted address',
    async () => {
      const predicted = predictSkyLayer(inputs);
      expect(predicted.nodes).toEqual([
        'usds',
        'sUsds',
        'daiUsds',
        'sUsdsPortal',
        'skyWithdrawalExecutor',
        'withdrawalSubsidy',
        'skyEscrowFactory',
        'multiPortalProofSubmitter',
      ]);
      for (const node of predicted.nodes) {
        expect(snapshot.prediction.addresses[node]).toBe(predicted.addresses[node]);
        await expect(client.getCode({ address: predicted.addresses[node]! })).resolves.not.toBe('0x');
      }
    },
    TIMEOUT,
  );

  it(
    'reports the runtime code hash the chain later reports, before anything is deployed',
    async () => {
      for (const node of snapshot.prediction.nodes) {
        const onChain = keccak256((await client.getCode({ address: snapshot.prediction.addresses[node]! }))!);
        expect(simulated[node]).toBe(onChain);
        expect(snapshot.codeHashes[node]).toBe(onChain);
      }
    },
    TIMEOUT,
  );

  it(
    'builds the sUSDS portal on the sUSDS the layer deployed',
    async () => {
      const sUsds = snapshot.prediction.addresses.sUsds!;
      const underlying = await client.readContract({
        address: snapshot.prediction.addresses.sUsdsPortal,
        abi: OxidePortalAbi,
        functionName: 'UNDERLYING',
      });
      expect(underlying.toLowerCase()).toBe(sUsds.toLowerCase());
      expect(snapshot.prediction.route.sUsds).toBe(sUsds);
      const usds = await client.readContract({ address: sUsds, abi: MockSUsdsAbi, functionName: 'USDS' });
      expect(usds.toLowerCase()).toBe(snapshot.prediction.addresses.usds!.toLowerCase());
    },
    TIMEOUT,
  );

  it(
    'builds the withdrawal subsidy with the DAI portal, so it pays DAI',
    async () => {
      const token = await client.readContract({
        address: snapshot.prediction.addresses.withdrawalSubsidy,
        abi: WithdrawalSubsidyAbi,
        functionName: 'TOKEN',
      });
      expect(token.toLowerCase()).toBe(inputs.dai.toLowerCase());
    },
    TIMEOUT,
  );

  it(
    'builds the escrow implementation against both portals and the Sky executor',
    async () => {
      const a = snapshot.prediction.addresses;
      const implementation = await client.readContract({
        address: a.skyEscrowFactory,
        abi: SkyEscrowFactoryAbi,
        functionName: 'IMPLEMENTATION',
      });
      const read = (functionName: 'FACTORY' | 'DAI_PORTAL' | 'SUSDS_PORTAL' | 'SKY_EXECUTOR') =>
        client.readContract({ address: implementation, abi: SkyEscrowAbi, functionName });
      expect((await read('FACTORY')).toLowerCase()).toBe(a.skyEscrowFactory.toLowerCase());
      expect((await read('DAI_PORTAL')).toLowerCase()).toBe(inputs.daiPortal.toLowerCase());
      expect((await read('SUSDS_PORTAL')).toLowerCase()).toBe(a.sUsdsPortal.toLowerCase());
      expect((await read('SKY_EXECUTOR')).toLowerCase()).toBe(a.skyWithdrawalExecutor.toLowerCase());
    },
    TIMEOUT,
  );

  it(
    'lets the mock converter and MockSUsds mint the USDS it deployed',
    async () => {
      for (const minter of [snapshot.prediction.addresses.daiUsds!, snapshot.prediction.addresses.sUsds!]) {
        await expect(
          client.readContract({
            address: snapshot.prediction.addresses.usds!,
            abi: TestERC20Abi,
            functionName: 'minters',
            args: [minter],
          }),
        ).resolves.toBe(true);
      }
    },
    TIMEOUT,
  );

  it(
    'registers the DAI portal and the sUSDS portal in the multi-portal submitter',
    async () => {
      const portals = await client.readContract({
        address: snapshot.prediction.addresses.multiPortalProofSubmitter,
        abi: MultiPortalProofSubmitterAbi,
        functionName: 'portals',
      });
      expect(portals.map(p => p.toLowerCase())).toEqual([
        inputs.daiPortal.toLowerCase(),
        snapshot.prediction.addresses.sUsdsPortal.toLowerCase(),
      ]);
    },
    TIMEOUT,
  );

  it(
    'reads every node back against what it was built with',
    async () => {
      // `deploySkyLayer` runs `verifySkyLayer`, which throws on the first immutable that disagrees. A second run
      // over the deployed layer proves the readback covers every node.
      await expect(verifySkyLayer(client, snapshot.prediction)).resolves.toBeUndefined();
    },
    TIMEOUT,
  );

  it('reads the environment the label is written against', () => {
    expect(snapshot.environment.rollup.toLowerCase()).toBe(inputs.rollup.toLowerCase());
    expect(snapshot.environment.fpcFunder.codeHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it(
    'refuses a DAI portal that does not hold the DAI',
    async () => {
      const other = { ...inputs, daiPortal: snapshot.prediction.addresses.sUsdsPortal, saltNamespace: 'test/sky-2' };
      await expect(deploySkyLayer(client, other)).rejects.toThrow(/not the DAI/);
    },
    TIMEOUT,
  );

  it(
    'refuses a DAI portal on another rollup version',
    async () => {
      const otherVersionPortal = await deployL1Contract(client, OxidePortalAbi, OxidePortalBytecode, [
        inputs.owner,
        { funder: inputs.registry, cut: 500_000_000_000_000_000n },
        CERT_MANAGER,
        NITRO_VALIDATOR,
        inputs.dai,
        inputs.registry,
        ROLLUP_VERSION + 1n,
        VERIFIERS,
        1_000_000_000_000_000_000n,
        500_000_000_000_000_000_000_000n,
      ]);
      const other = {
        ...inputs,
        daiPortal: otherVersionPortal.address.toString() as Address,
        saltNamespace: 'test/sky-3',
      };
      await expect(deploySkyLayer(client, other)).rejects.toThrow(/deposit into another rollup/);
    },
    TIMEOUT,
  );

  it(
    'is idempotent: a second run deploys nothing and reads the same layer back',
    async () => {
      await expect(deploySkyLayer(client, inputs)).resolves.toEqual(snapshot);
    },
    TIMEOUT,
  );
});
