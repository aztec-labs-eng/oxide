// Issues a credential for a real zkPassport proof, with the PXE proving, and then authorizes a deposit with it.
//
// The suite runs in this process on the network that `aztec start --local-network` starts, and not on `RollupSetup`.
// The proof fixture is bound to the rollup version of that network and to its third test account, and the zkPassport
// library finds the registry at an address that only the first two test accounts of that network give.
//
// The fixture and the compiled registry come from the zkpassport-packages ref that `zkpassport_credentials_contract`
// names. `noir-projects/bootstrap.sh` copies them into the `target/` of that package.
import { createLocalNetwork } from '@aztec-labs/aztec';
import { type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall, Contract } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { Capsule } from '@aztec-labs/aztec.js/tx';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { startAnvil } from '@aztec-labs/ethereum/test';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';
import { registerInitialLocalNetworkAccountsInWallet } from '@aztec-labs/wallets/testing';

import { DepositAuthContract } from '@oxide/noir-contracts.js/DepositAuth';
import { ZkPassportCredentialsContract } from '@oxide/noir-contracts.js/ZkPassportCredentials';
import { authorize } from '@oxide/oxide-client/verified_deposit.js';
import { authorizationLeaf } from '@oxide/oxide-lib/authorization.js';

import { jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { createTestClient, http } from 'viem';

/** The fields of `outer_count_7_sanctions_facematch.json` that this suite reads. */
interface ProofFixture {
  vkeyFields: string[];
  proof: string[];
  publicInputs: string[];
  circuitVersionPacked: string;
  vkeyHashBB: string;
  nowTimestamp: number;
  /** The hostname that the request of the proof came from. */
  serviceDomain: string;
  certificateRegistryRoot: string;
  circuitRegistryRoot: string;
  sanctionsRoot: string;
  oprfPkHash: string;
  faceMatch: {
    rootKeyLeaf: string;
    environment: 'development' | 'production';
    appIdHash: string;
    integrityPubkeyHash: string;
    mode: 'regular' | 'strict';
    revocationRoot?: string;
  };
  bindAddress: string;
  bindChainId: number;
}

const TARGET = new URL('../../../noir-projects/zkpassport_credentials_contract/target/', import.meta.url);
const readTarget = (name: string) => JSON.parse(readFileSync(new URL(name, TARGET), 'utf8'));
const fixture = readTarget('outer_count_7_sanctions_facematch.json') as ProofFixture;
const registryArtifact = loadContractArtifact(
  readTarget('zkpassport_registry_contract-ZKPassportRegistry.json') as NoirCompiledContract,
);

// The values of `zkpassport_registry_contract::local_network_registry` and `::types` in zkpassport-packages.
const LOCAL_NETWORK_REGISTRY_SALT = sha256ToField([Buffer.from('ZKPASSPORT::AZTEC::LOCAL_NETWORK_REGISTRY')]);
const LOCAL_NETWORK_REGISTRY_VALIDITY_WINDOW = 86_400n;
const MODE_VALID_WITHIN_WINDOW = 3;
const REGISTRY_CERTIFICATE = 1n;
const REGISTRY_CIRCUIT = 2n;
const REGISTRY_SANCTIONS = 3n;
/** The registry applies each change after this delay, in seconds. */
const REGISTRY_DELAY = 86_400;

// The capsule slots of `zkpassport::constants`, and the number of fields of the vk in the proof capsule.
const PROOF_CAPSULE_SLOT = 1n;
const SANCTIONS_CAPSULE_SLOT = 3n;
const FACE_MATCH_CAPSULE_SLOT = 4n;
const VK_FIELDS = 115;

const DAY = 86_400n;
const DURATION = 30n * DAY;
const BINDING_PERIOD = 30n * DAY;
/** North Korea, in the form `create_policy` takes: the country that the proof of the fixture excludes. */
const EXCLUDED = [0x50524b, ...Array<number>(15).fill(0)];
/** The policy of the first credential, and a policy in another namespace, where the passport has no claim. */
const POLICY = 0;
const POLICY_IN_ANOTHER_NAMESPACE = 1;

const TIER = 0;
const TIER_LIMIT = 10_000n * 10n ** 18n;
const PORTAL = EthAddress.fromString('0x5fbdb2315678afecb367f032d93f642f64180aa3');
const DEPOSITOR = EthAddress.fromString('0x11223344556677889900aabbccddeeff00112233');

describe('e2e_zkpassport_credentials', () => {
  // The suite takes about one minute on a laptop. A CI runner proves more slowly.
  jest.setTimeout(600_000);

  let stop: () => Promise<void>;
  let node: Awaited<ReturnType<typeof createLocalNetwork>>['node'];
  /** Sends the setup transactions without proofs. */
  let wallet: EmbeddedWallet;
  /** Proves each transaction that it sends. Only a real proof runs the recursive check of the zkPassport proof. */
  let provingWallet: EmbeddedWallet;
  let user: AztecAddress;
  let credentials: ZkPassportCredentialsContract;
  let depositAuth: DepositAuthContract;
  let proofCapsule: Fr[];
  const logger = getLogger();

  /** The capsules that `issue` reads, with `proof` as the proof capsule. They are in the scope of `user`. */
  const capsules = (proof: Fr[]) => [
    new Capsule(credentials.address, new Fr(PROOF_CAPSULE_SLOT), proof, user),
    new Capsule(credentials.address, new Fr(SANCTIONS_CAPSULE_SLOT), [Fr.fromHexString(fixture.sanctionsRoot)], user),
    new Capsule(
      credentials.address,
      new Fr(FACE_MATCH_CAPSULE_SLOT),
      [
        Fr.fromHexString(fixture.faceMatch.rootKeyLeaf),
        new Fr(fixture.faceMatch.environment === 'production' ? 1n : 0n),
        Fr.fromHexString(fixture.faceMatch.appIdHash),
        Fr.fromHexString(fixture.faceMatch.integrityPubkeyHash),
        new Fr(fixture.faceMatch.mode === 'strict' ? 2n : 1n),
        Fr.fromHexString(fixture.faceMatch.revocationRoot ?? '0x00'),
      ],
      user,
    ),
  ];

  const timestamp = async () => (await node.getBlockData('latest'))!.header.globalVariables.timestamp;

  beforeAll(async () => {
    const anvil = await startAnvil({ port: 0 });
    // The chain starts one hour before the date of the proof, which is in 2050. A network that starts now and then
    // warps to that date has millions of epochs to account for, and its stop waits for that work.
    const l1 = createTestClient({ mode: 'anvil', transport: http(anvil.rpcUrl) });
    await l1.setNextBlockTimestamp({ timestamp: BigInt(fixture.nowTimestamp) - 3600n });
    await l1.mine({ blocks: 1 });
    const network = await createLocalNetwork({ l1RpcUrls: [anvil.rpcUrl] }, () => {});
    node = network.node;
    wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: false } });
    provingWallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: true } });
    stop = async () => {
      await provingWallet.stop();
      await wallet.stop();
      await network.stop();
      await anvil.stop();
    };

    // Test accounts 0 and 1 deploy the registry. Their addresses depend on the Aztec version, so the registry is not at
    // zkPassport's local network address, and the credentials contract takes its address. The proof is bound to test
    // account 2 and to the rollup version of this network.
    const [admin, operator, boundAccount] = await registerInitialLocalNetworkAccountsInWallet(wallet);
    await registerInitialLocalNetworkAccountsInWallet(provingWallet);
    user = boundAccount!;
    expect(user.toString()).toBe(fixture.bindAddress);
    expect((await node.getNodeInfo()).rollupVersion).toBe(fixture.bindChainId);

    const { contract: registry, instance: registryInstance } = await Contract.deploy(
      wallet,
      registryArtifact,
      [admin, operator, MODE_VALID_WITHIN_WINDOW, LOCAL_NETWORK_REGISTRY_VALIDITY_WINDOW],
      undefined,
      { salt: LOCAL_NETWORK_REGISTRY_SALT, universalDeploy: true },
    ).send({ from: admin! });

    // A root is valid from a time before the date of the proof.
    const validFrom = BigInt(fixture.nowTimestamp) - 100n;
    const version = Fr.fromHexString(fixture.circuitVersionPacked);
    const vkHash = Fr.fromHexString(fixture.vkeyHashBB);
    await new BatchCall(wallet, [
      registry.methods.update_root(
        REGISTRY_CERTIFICATE,
        Fr.fromHexString(fixture.certificateRegistryRoot),
        0n,
        validFrom,
      ),
      registry.methods.update_root(REGISTRY_CIRCUIT, Fr.fromHexString(fixture.circuitRegistryRoot), 0n, validFrom),
      registry.methods.update_root(REGISTRY_SANCTIONS, Fr.fromHexString(fixture.sanctionsRoot), 0n, validFrom),
    ]).send({ from: operator! });
    await new BatchCall(wallet, [
      registry.methods.add_accepted_vk(version, vkHash),
      registry.methods.set_version_status(version, true),
      registry.methods.set_oprf_pk_hash(Fr.fromHexString(fixture.oprfPkHash)),
    ]).send({ from: admin! });

    // The domain of the fixture, hashed as `scope_hash` hashes it. Dev mode is off: the fixture is a real passport.
    const domain = sha256ToField([Buffer.from(fixture.serviceDomain)]);
    const credentialsDeploy = await ZkPassportCredentialsContract.deploy(
      wallet,
      admin!,
      domain,
      false,
      registry.address,
    ).send({
      from: admin!,
    });
    credentials = credentialsDeploy.contract;
    await new BatchCall(wallet, [
      credentials.methods.create_policy(DURATION, true, BINDING_PERIOD, 1n, EXCLUDED),
      credentials.methods.create_policy(DURATION, true, BINDING_PERIOD, 2n, EXCLUDED),
    ]).send({ from: admin! });

    const depositAuthDeploy = await DepositAuthContract.deploy(wallet, admin!).send({ from: admin! });
    depositAuth = depositAuthDeploy.contract;
    // eslint-disable-next-line camelcase
    await depositAuth.methods.add_tier({ credentials: credentials.address, policy_id: POLICY }).send({ from: admin! });
    await depositAuth.methods.set_limit(TIER, PORTAL, TIER_LIMIT).send({ from: admin! });

    // The proving wallet executes the three contracts, so it needs their instances and artifacts.
    await provingWallet.registerContract(registryInstance, registryArtifact);
    await provingWallet.registerContract(credentialsDeploy.instance, ZkPassportCredentialsContract.artifact);
    await provingWallet.registerContract(depositAuthDeploy.instance, DepositAuthContract.artifact);

    // To a time after the registry applies the changes above, and inside the 7 days in which the proof is fresh.
    await node.warpL2TimeAtLeastTo(fixture.nowTimestamp + REGISTRY_DELAY + 120);
    const { result: accepted } = await registry.methods.is_vk_accepted(version, vkHash).simulate({ from: admin! });
    expect(accepted).toBe(true);

    proofCapsule = [...fixture.vkeyFields, ...fixture.proof, ...fixture.publicInputs, fixture.circuitVersionPacked].map(
      field => Fr.fromHexString(field),
    );
  });

  afterAll(() => stop?.());

  // TXE and a simulation do not run the recursive check of the zkPassport proof. Only the real client proof does.
  // The other checks of `issue` pass here, because only a field of the proof is different.
  it('cannot prove issue for a proof with one changed field', async () => {
    const changed = [...proofCapsule];
    const index = VK_FIELDS + 229;
    changed[index] = new Fr(changed[index]!.toBigInt() ^ 1n);
    const issue = credentials.withWallet(provingWallet).methods.issue(user, POLICY);

    await issue.simulate({ from: user, capsules: capsules(changed) });
    await expect(issue.send({ from: user, capsules: capsules(changed) })).rejects.toThrow(
      'Failed to verify the generated proof',
    );
  });

  it('issues a credential for the real proof, with the PXE proving', async () => {
    const start = Date.now();
    await credentials
      .withWallet(provingWallet)
      .methods.issue(user, POLICY)
      .send({ from: user, capsules: capsules(proofCapsule) });
    logger.info(
      `[zkpassport-credentials] issue with a real client proof: ${((Date.now() - start) / 1000).toFixed(0)} s`,
    );

    // The credential counts from the date of the proof, which is before the time of the chain.
    const { result: validUntil } = await credentials
      .withWallet(provingWallet)
      .methods.valid_until(user, POLICY)
      .simulate({ from: user });
    expect(validUntil).toBe(BigInt(fixture.nowTimestamp) + DURATION);
  });

  it('authorizes a deposit with the credential', async () => {
    const deadline = BigInt(fixture.nowTimestamp) + DURATION;
    expect(deadline).toBeGreaterThan(await timestamp());

    const { authorization, txHash } = await authorize(
      depositAuth.withWallet(provingWallet),
      { user, portal: PORTAL, depositor: DEPOSITOR, salt: Fr.random(), tier: TIER, held: TIER, deadline },
      { from: user },
    );
    expect(authorization.maxAmount).toBe(TIER_LIMIT);

    // The message is the authorization that the depositor gives to the portal.
    const info = await node.getNodeInfo();
    const leaf = authorizationLeaf(
      {
        depositAuth: depositAuth.address,
        l1Portal: PORTAL,
        l1ChainId: BigInt(info.l1ChainId),
        rollupVersion: BigInt(info.rollupVersion),
      },
      authorization,
    );
    const effect = await node.getTxEffect(txHash);
    expect(effect!.data.l2ToL1Msgs.map(message => message.toString())).toEqual([leaf.toString()]);
  });

  // TXE accepts a read of a nullifier that is pending in the same transaction and that no call pushed, so this
  // transaction is the proof that the kernel accepts the second call's read of the claim that the first call pushed.
  // The kernel circuits check the read with and without proof generation, so the wallet without proofs sends it.
  it('issues two times in one transaction with one claim of the passport', async () => {
    const issue = () => credentials.methods.issue(user, POLICY_IN_ANOTHER_NAMESPACE);
    const { receipt } = await new BatchCall(wallet, [issue(), issue()]).send({
      from: user,
      capsules: capsules(proofCapsule),
    });

    const effect = await node.getTxEffect(receipt.txHash);
    // The nullifier of the transaction, the identity nullifier and the claim nullifier.
    expect(effect!.data.nullifiers).toHaveLength(3);
    expect(effect!.data.noteHashes).toHaveLength(2);
  });
});
