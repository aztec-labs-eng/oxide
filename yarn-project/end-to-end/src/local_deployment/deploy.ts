import { Fr } from '@aztec-labs/aztec.js/fields';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import * as l1 from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { publishAndLockOxideToken } from '@oxide/oxide-client/token.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import { TEE_REGISTRY_L2_RECIPIENT } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Address, type Hex, createPublicClient, getContract, http, keccak256, parseAbi, parseUnits } from 'viem';
import { mainnet } from 'viem/chains';

import { deployTestCertManager } from '../test_utils/tee/deploy_test_cert_manager.js';
import { LOCAL_DEV_PCR0, generateTestCertChain } from '../test_utils/tee/gen_test_attestation.js';
import { type BridgeSeed, DATA, L1_RPC, type LocalRuntimeConfig, RESOLVER_RPC, devKey, rpc } from './config.js';
import { applyEtherplan, deployerModule, localMixer } from './etherplan.js';
import { deployFeatures } from './features.js';
import type { LocalNetwork } from './network.js';
import type { LocalSeeds } from './seeds.js';

const eth = (address: string) => EthAddress.fromString(address);
const ERC20 = parseAbi([
  'function transfer(address,uint256) returns(bool)',
  'function balanceOf(address) view returns(uint256)',
  'function decimals() view returns(uint8)',
]);

/** Transfer forked tokens from a funded holder. Every request goes to the local Anvil instance. */
export async function fundToken(token: Address, recipient: Address, amount: bigint): Promise<void> {
  const client = createPublicClient({ chain: mainnet, transport: http(L1_RPC) });
  const holders = [
    '0x28C6c06298d514Db089934071355E5743bf21d60',
    '0x47ac0Fb4F2D84898e4D9C4d962e0A7D2A42D923F',
    '0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7',
  ].map(address => address.toLowerCase() as Address);
  for (const holder of holders) {
    if (
      (await client.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [holder] })) < amount
    ) {
      continue;
    }
    try {
      const { result } = await client.simulateContract({
        address: token,
        abi: ERC20,
        functionName: 'transfer',
        args: [recipient, amount],
        account: holder,
      });
      if (!result) {
        continue;
      }
    } catch {
      continue;
    }
    await rpc(L1_RPC, 'anvil_setBalance', [holder, '0x56bc75e2d63100000']);
    await rpc(L1_RPC, 'anvil_impersonateAccount', [holder]);
    try {
      const { encodeFunctionData } = await import('viem');
      const hash = (await rpc(L1_RPC, 'eth_sendTransaction', [
        {
          from: holder,
          to: token,
          data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [recipient, amount] }),
          gas: '0x493e0',
        },
      ])) as Hex;
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') {
        throw new Error('Fork token transfer reverted');
      }
      return;
    } finally {
      await rpc(L1_RPC, 'anvil_stopImpersonatingAccount', [holder]);
    }
  }
  throw new Error(`No configured fork holder can transfer enough ${token}; use another fork block or funded holder`);
}

export async function deployOxide(network: LocalNetwork, seeds: LocalSeeds, runtime: LocalRuntimeConfig) {
  const client = createExtendedL1Client([L1_RPC], devKey(3), mainnet, 250);
  const publicClient = createPublicClient({ chain: mainnet, transport: http(L1_RPC), pollingInterval: 100 });
  const owner = client.account.address as Address;
  const send = async (hash: Promise<Hex>) => {
    if ((await publicClient.waitForTransactionReceipt({ hash: await hash })).status !== 'success') {
      throw new Error('Local configuration transaction reverted');
    }
  };
  const codeHash = async (address: Address): Promise<Hex> => {
    const code = await publicClient.getCode({ address });
    if (!code) {
      throw new Error('Missing contract code at ' + address);
    }
    return keccak256(code);
  };
  const { rollupVersion, l1ContractAddresses } = network.deployment;
  const registryValues = {
    registryAddress: l1ContractAddresses.registryAddress.toString(),
    registryCodeHash: await codeHash(l1ContractAddresses.registryAddress.toString()),
  };
  const chain = generateTestCertChain({
    notBeforeMillis: Number((await publicClient.getBlock()).timestamp) * 1000 - 86_400_000,
  });
  writeFileSync(path.join(DATA, 'tee-chain.json'), JSON.stringify(chain), { mode: 0o600 });
  const certManager = await deployTestCertManager(client, chain.rootArgs);
  const nitroValidator = await l1.deployNitroValidator(client, certManager);
  const { computeAccountFactoryPins } = await deployerModule<{
    computeAccountFactoryPins(
      chainId: number,
      mixer: string,
      artifactFile: string,
    ): Promise<{
      accountFactoryCodeHash: Hex;
      accountImplementationCodeHash: Hex;
    }>;
  }>('resolver/account_factory_pins.js');
  const accountPins = await computeAccountFactoryPins(
    1,
    localMixer('accounts'),
    'dist/l1_contracts/artifacts/OxideAccountFactory.sol/OxideAccountFactory.json',
  );
  const channel = await applyEtherplan('channel', 'channel', {}, ['operationExecutor'], {
    deployers: [4],
    owner: false,
  });
  const foundation = await applyEtherplan(
    'bridge-factory',
    'foundation',
    {
      ...registryValues,
      owner,
      rollupVersion: String(rollupVersion),
      inbox: l1ContractAddresses.inboxAddress.toString(),
      pcr0Hash: hashPcr0(LOCAL_DEV_PCR0).toString(),
      teeRegistryL2Recipient: new Fr(TEE_REGISTRY_L2_RECIPIENT).toString(),
      teeAttestationPinned: true,
      teeCertManagerAddress: certManager.toString(),
      teeCertManagerCodeHash: await codeHash(certManager.toString()),
      teeNitroValidatorAddress: nitroValidator.toString(),
      teeNitroValidatorCodeHash: await codeHash(nitroValidator.toString()),
    },
    ['frozenNotesVerifier', 'frozenDepositsVerifier', 'unprocessedDepositVerifier', 'teeRegistry', 'portalFactory'],
    { owner: false },
  );
  const accounts = await applyEtherplan(
    'accounts',
    'accounts',
    {
      owner,
      domainOwner: owner,
      accountFactoryCodeHash: accountPins.accountFactoryCodeHash,
      accountImplementationCodeHash: accountPins.accountImplementationCodeHash,
    },
    ['nameRegistry', 'accountMetadataRegistry', 'accountFactory'],
    { deployers: [3] },
  );
  const teeRegistry = new l1.TeeRegistryContract(client, eth(foundation.teeRegistry));
  const factory = new l1.PortalFactoryContract(client, eth(foundation.portalFactory));
  const operationExecutor = channel.operationExecutor;
  const accountFactory = accounts.accountFactory;
  const { contract: broadcaster } = await BroadcasterContract.deploy(network.wallet).send({
    from: network.accounts[0].address,
  });
  const nameSeed = seeds.nameCore;
  const { deriveClaimFpcAddress } = await deployerModule<{
    deriveClaimFpcAddress(input: BridgeSeed['claimFpc']): Promise<string>;
  }>('bridge/derive_claim_fpc_address.js');
  type WithdrawalInputs = {
    mixer: string;
    portal: Address;
    owner: Address;
    priceFeed: Address;
    asset: Address;
    assetDecimals: number;
    fee: string;
  };
  const withdrawalPins = await deployerModule<{
    fpcFunderAddress(
      input: WithdrawalInputs,
      funder: {
        chainId: number;
        registry: Address;
        rollupVersion: string;
        l2Beneficiary: string;
      },
    ): Address;
    computeWithdrawalExecutorPins(
      input: WithdrawalInputs & { beneficiary: Address },
      name: 'plainWithdrawalExecutor' | 'stablecoinWithdrawalExecutor',
    ): {
      executorCodeHash: Hex;
      subsidyCodeHash: Hex;
      subsidy: Address;
    };
  }>('bridge/withdrawal_executor_pins.js');
  const { rowResources, executorResource } = await deployerModule<{
    rowResources(
      key: string,
      row: {
        portal: Address;
        portalCodeHash: Hex;
        token: Address;
        priceFeed: Address;
        priceFeedCodeHash: Hex;
        config: string[];
        sweepGasCeilings: Record<string, string>;
      },
    ): string;
    executorResource(executor: { address: Address; codeHash: Hex }): string;
  }>('names/name_core.js');
  const rows = [executorResource({ address: operationExecutor, codeHash: await codeHash(operationExecutor) })];
  const bridges = [];
  for (const [key, { id, seed: document }] of Object.entries(seeds.bridges)) {
    console.log(`Deploying ${key} from seed ${id}`);
    const d = document.deployment;
    if (
      (await codeHash(d.underlyingAddress)) !== d.underlyingCodeHash ||
      (await codeHash(d.withdrawalPriceFeedAddress)) !== d.withdrawalPriceFeedCodeHash
    ) {
      throw new Error('Fork code does not match the production ' + key + ' seed');
    }
    const args = {
      underlying: eth(d.underlyingAddress),
      txAmountCap: BigInt(d.txAmountCap),
      rate: BigInt(d.rate),
      globalLimit: BigInt(d.globalLimit),
    };
    const predicted = await factory.predictPortalAddress(args);
    const token = await publishAndLockOxideToken(
      network.wallet,
      { portal: predicted, teeRegistry: teeRegistry.address, ...document.token, maxNoteAmount: args.txAmountCap },
      network.accounts[0].address,
    );
    const { portal } = await factory.deployPortal(args, token.address, { waitForReceipt: true });
    const label = 'bridge-' + key;
    const fpcBeneficiary = await deriveClaimFpcAddress(document.claimFpc);
    const inputs: WithdrawalInputs = {
      mixer: localMixer(label),
      portal: portal.address.toString(),
      owner,
      priceFeed: d.withdrawalPriceFeedAddress,
      asset: d.underlyingAddress,
      assetDecimals: document.token.decimals,
      fee: d.withdrawalFee,
    };
    const beneficiary = withdrawalPins.fpcFunderAddress(inputs, {
      chainId: 1,
      registry: registryValues.registryAddress,
      rollupVersion: String(rollupVersion),
      l2Beneficiary: fpcBeneficiary,
    });
    const pins = withdrawalPins.computeWithdrawalExecutorPins({ ...inputs, beneficiary }, 'plainWithdrawalExecutor');
    const stablecoinPins = withdrawalPins.computeWithdrawalExecutorPins(
      { ...inputs, beneficiary },
      'stablecoinWithdrawalExecutor',
    );
    const deployed = await applyEtherplan(
      'bridge',
      label,
      {
        ...registryValues,
        owner,
        rollupVersion: String(rollupVersion),
        underlyingAddress: d.underlyingAddress,
        underlyingCodeHash: d.underlyingCodeHash,
        withdrawalPriceFeedAddress: d.withdrawalPriceFeedAddress,
        withdrawalPriceFeedCodeHash: d.withdrawalPriceFeedCodeHash,
        withdrawalExecutorCodeHash: pins.executorCodeHash,
        withdrawalSubsidyCodeHash: pins.subsidyCodeHash,
        stablecoinWithdrawalExecutorCodeHash: stablecoinPins.executorCodeHash,
        stablecoinWithdrawalSubsidyCodeHash: stablecoinPins.subsidyCodeHash,
        teeRegistryAddress: foundation.teeRegistry,
        teeRegistryCodeHash: await codeHash(foundation.teeRegistry),
        portalFactoryAddress: foundation.portalFactory,
        portalFactoryCodeHash: await codeHash(foundation.portalFactory),
        frozenNotesRefundVerifier: foundation.frozenNotesVerifier,
        frozenDepositsRefundVerifier: foundation.frozenDepositsVerifier,
        unprocessedDepositRefundVerifier: foundation.unprocessedDepositVerifier,
        portal: portal.address.toString(),
        portalCodeHash: await codeHash(portal.address.toString()),
        l2Token: token.address.toString(),
        rollup: l1ContractAddresses.rollupAddress.toString(),
        inbox: l1ContractAddresses.inboxAddress.toString(),
        outbox: l1ContractAddresses.outboxAddress.toString(),
        txAmountCap: d.txAmountCap,
        rate: d.rate,
        globalLimit: d.globalLimit,
        plainWithdrawalExecutorFee: d.withdrawalFee,
        fpcBeneficiary,
        subsidyPolicyEnabled: true,
        subsidyPerProverClaim: document.policies.pricing.subsidyPerProverClaim,
      },
      [
        'fpcFunder',
        'firstProverProofSubmitter',
        'plainWithdrawalExecutor',
        'stablecoinWithdrawalExecutor',
        'proverSubsidy',
      ],
    );
    for (const address of [pins.subsidy, stablecoinPins.subsidy]) {
      const withdrawal = getContract({ address, abi: l1.PlainWithdrawalSubsidyAbi, client });
      for (const flow of d.withdrawalSubsidyEnabled ? [0, 1, 2, 3] : []) {
        const pricing = document.policies.pricing;
        await send(
          withdrawal.write.setFlowPricing([
            flow,
            {
              startPriceWei: BigInt(
                flow === 0 ? pricing.withdrawalSubsidyStartPriceWei : pricing.refundSubsidyStartPriceWei,
              ),
              maxSubsidy: BigInt(flow === 0 ? pricing.maxSubsidyPerWithdrawal : pricing.maxSubsidyPerRefund),
            },
          ]),
        );
      }
    }
    rows.push(
      rowResources(key, {
        portal: portal.address.toString(),
        portalCodeHash: await codeHash(portal.address.toString()),
        token: d.underlyingAddress,
        priceFeed: d.withdrawalPriceFeedAddress,
        priceFeedCodeHash: d.withdrawalPriceFeedCodeHash,
        config: [
          document.policies.deposits.targetRelayerProfit,
          document.policies.deposits.maxSubsidyPerOperation,
          document.policies.deposits.minCreditedAmount,
        ],
        sweepGasCeilings: nameSeed.sweepGasCeilings,
      }),
    );
    bridges.push({
      key,
      bridgeId: id.startsWith('brg-') ? id : `brg-${id}`,
      portal: portal.address.toString(),
      l2Token: token.address.toString(),
      token: d.underlyingAddress,
      proverSubsidy: deployed.proverSubsidy,
      plainWithdrawalExecutor: deployed.plainWithdrawalExecutor,
      withdrawalSubsidy: pins.subsidy,
      stablecoinWithdrawalExecutor: deployed.stablecoinWithdrawalExecutor,
      stablecoinWithdrawalSubsidy: stablecoinPins.subsidy,
      fpcFunder: deployed.fpcFunder,
      fpcBeneficiary,
      l2TokenImmutables: {
        portal: portal.address.toString(),
        teeRegistry: teeRegistry.address.toString(),
        ...document.token,
        maxNoteAmount: d.txAmountCap,
      },
    });
  }
  const dai = bridges.find(bridge => bridge.key === seeds.feeBridgeKey)!;
  const tableSeed = seeds.table;
  const beneficiary = bridges.find(bridge => bridge.key === tableSeed.beneficiaryRow)!;
  const intentIds = new Map([
    ['deposit', l1.SipaIntent.Deposit],
    ['registration', l1.SipaIntent.Registration],
    ['add_passkey', l1.SipaIntent.AddPasskey],
  ]);
  const tableContracts = await applyEtherplan(
    'forwarding-table',
    'forwarding-table',
    {
      owner,
      rollupVersion: String(rollupVersion),
      initialBeneficiary: owner,
      beneficiary: beneficiary.fpcFunder,
      previousBeneficiary: owner,
    },
    ['forwardingTable'],
  );
  const table = tableContracts.forwardingTable;
  const forwarding = getContract({ address: table, abi: l1.ForwardingTableAbi, client });
  for (const bridge of bridges) {
    await send(
      forwarding.write.addRow([
        bridge.token,
        bridge.portal,
        Object.entries(tableSeed.rows[bridge.key].intents).map(([intent, fee]) => ({
          intent: intentIds.get(intent)!,
          beneficiaryFee: BigInt(fee.beneficiaryFee),
          sweepTip: BigInt(fee.sweepTip),
        })),
      ]),
    );
  }
  const core = await applyEtherplan(
    'name-core',
    'name-core',
    {
      owner,
      nameRegistryAddress: accounts.nameRegistry,
      nameRegistryCodeHash: await codeHash(accounts.nameRegistry),
      accountFactoryAddress: accountFactory,
      accountFactoryCodeHash: await codeHash(accountFactory),
      feeTokenAddress: dai.token,
      feeTokenCodeHash: await codeHash(dai.token),
      aztecRegistryAddress: registryValues.registryAddress,
      aztecRegistryCodeHash: registryValues.registryCodeHash,
      registrationMin: nameSeed.registrationMin,
      registrationFee: nameSeed.registrationFee,
      initialBeneficiary: owner,
      rollupVersion: String(rollupVersion),
      forwardingTableAddress: table,
      feeTokenFunder: dai.fpcFunder,
    },
    [
      'sipaFactory',
      'depositSIPA',
      'registrationSIPA',
      'addPasskeySIPA',
      'namePortal',
      'registrationController',
      'resolverRelations',
      'resolverTranscript',
      'resolverVerifier',
      'resolver',
      'depositSubsidy_dai',
      'depositSubsidy_susds',
    ],
    { files: { 'rows.ethp': rows.join('\n') } },
  );
  const readyBridges = bridges.map(bridge => ({ ...bridge, depositSubsidy: core['depositSubsidy_' + bridge.key] }));
  const features = await deployFeatures(
    seeds,
    Object.fromEntries(bridges.map(bridge => [bridge.key, bridge])),
    {
      owner,
      rollupVersion: String(rollupVersion),
      rollup: l1ContractAddresses.rollupAddress.toString(),
      operationExecutor,
    },
    codeHash,
    async (subsidy, values) => {
      await send(
        client.writeContract({
          address: subsidy,
          abi: parseAbi(['function setConfig(uint128,uint128,uint128)']),
          functionName: 'setConfig',
          args: values.map(BigInt) as [bigint, bigint, bigint],
        }),
      );
    },
  );
  const feeIndex = bridges.findIndex(bridge => bridge.key === seeds.feeBridgeKey);
  const decimals = seeds.bridges[seeds.feeBridgeKey].seed.token.decimals;
  for (const [recipient, amount] of [
    [owner, runtime.funding.owner],
    [readyBridges[feeIndex].depositSubsidy, runtime.funding.depositSubsidy],
    [readyBridges[feeIndex].withdrawalSubsidy, runtime.funding.withdrawalSubsidy],
    [readyBridges[feeIndex].stablecoinWithdrawalSubsidy, runtime.funding.withdrawalSubsidy],
  ] as const) {
    if (parseUnits(amount, decimals) > 0n) {
      await fundToken(dai.token, recipient, parseUnits(amount, decimals));
    }
  }
  if (Number(runtime.funding.featureSubsidy) > 0) {
    for (const feature of Object.values(features)) {
      for (const [name, address] of Object.entries(feature.contracts)) {
        if (!name.endsWith('Subsidy')) {
          continue;
        }
        const token = await publicClient.readContract({
          address,
          abi: parseAbi(['function TOKEN() view returns(address)']),
          functionName: 'TOKEN',
        });
        const tokenDecimals = await publicClient.readContract({ address: token, abi: ERC20, functionName: 'decimals' });
        await fundToken(token, address, parseUnits(runtime.funding.featureSubsidy, tokenDecimals));
      }
    }
  }
  const names = {
    nameRegistry: accounts.nameRegistry,
    accountMetadataRegistry: accounts.accountMetadataRegistry,
    sipaFactory: core.sipaFactory,
    sipaResolver: core.resolver,
  };
  const resolverPrivateKey = Buffer.from(devKey(4).slice(2), 'hex');
  const { secp256k1 } = await import('@noble/curves/secp256k1');
  const publicKey = Secp256k1Point.fromSec1(secp256k1.getPublicKey(resolverPrivateKey, false)).toCoordinates();
  await l1.setResolverOperator(client, publicClient, names.accountMetadataRegistry, {
    publicKey,
    l2Address: network.accounts[1].address.toString(),
    url: RESOLVER_RPC,
    oxidePortal: table,
  });
  return {
    client,
    teeRegistry,
    bridges: readyBridges,
    features,
    feeBridgeKey: seeds.feeBridgeKey,
    names,
    accountFactory,
    namePortal: core.namePortal,
    registrationController: core.registrationController,
    table,
    implementations: {
      depositSIPAImplementation: core.depositSIPA,
      registrationSIPAImplementation: core.registrationSIPA,
    },
    operationExecutor,
    broadcaster: broadcaster.address.toString(),
    resolverPrivateKey: devKey(4),
    rollupVersion: String(rollupVersion),
  };
}

export type LocalDeployment = Awaited<ReturnType<typeof deployOxide>>;
