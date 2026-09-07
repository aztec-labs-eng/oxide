// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Pool} from "@periphery/Pool.sol";
import {NameRegistry} from "@periphery/NameRegistry.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {NamePortal} from "@periphery/NamePortal.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {RegistrationSIPA, REGISTRATION_SWEEP_FEE} from "@periphery/RegistrationSIPA.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {Resolver} from "@periphery/Resolver.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {Decoder} from "@core/lib/Decoder.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IHaveVersion, IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
// The registry takes the OZ 5.6.1 IERC20, a distinct type from the Aztec-vendored `@oz` one above.
import {IERC20 as IERC20OZ} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockCertManager} from "@test/fixtures/MockCertManager.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {MockProofVerifier} from "@test/fixtures/MockProofVerifier.sol";
import {MockInbox} from "@test/fixtures/MockInbox.sol";
import {MockNitroValidator} from "@test/fixtures/MockNitroValidator.sol";
import {MockOutbox} from "@test/fixtures/MockOutbox.sol";
import {MockRegistry} from "@test/fixtures/MockRegistry.sol";
import {MockRollup} from "@test/fixtures/MockRollup.sol";

abstract contract OxidePortalBase is Test {
  OxidePortal internal portal;
  Pool internal pool;
  NameRegistry internal nameRegistry;
  AccountMetadataRegistry internal metadataRegistry;
  RegistrationController internal registrationController;
  NamePortal internal namePortal;
  IOxideAccountFactory internal accountFactory;
  SIPAFactory internal sipaFactory;
  /// @dev The one fee store the implementations carry; every SIPA in the fixture is charged by it.
  DepositSIPA internal depositSIPAImplementation;
  RegistrationSIPA internal registrationSIPAImplementation;
  Resolver internal resolver;
  DepositSubsidyManager internal depositSubsidyManager;
  /// @dev The suite's ETH/USD feed. Deployed here so every test of a suite sees it at the same address — the deploy
  ///      script test writes it to the process environment, which forge shares across concurrently running tests.
  AggregatorV3Interface internal ethUsdFeed;
  /// @dev Unconfigured, so every quote is zero; Pool tests exercising tips pass it as the batch manager.
  IWithdrawalSubsidyManager internal withdrawalSubsidyManager;
  TestERC20 internal underlying;
  MockInbox internal inbox;
  IInbox internal wiredInbox;
  MockOutbox internal outbox;
  IOutbox internal wiredOutbox;
  MockRollup internal rollup;
  MockRegistry internal registry;
  MockProofVerifier internal frozenNotesRefundVerifier;
  MockProofVerifier internal frozenDepositRefundVerifier;
  MockProofVerifier internal unprocessedDepositRefundVerifier;
  MockCertManager internal certManager;
  MockNitroValidator internal nitroValidator;

  bytes32 internal constant L2_PORTAL = bytes32(uint256(0xB12D6E));
  uint256 internal constant ROLLUP_VERSION = 7;
  uint256 internal constant DEFAULT_CHECKPOINT_NUMBER = 11;
  bytes32 internal constant DEFAULT_ARCHIVE_ROOT = bytes32(uint256(0xA11CE));

  uint256 internal constant RATE = 1 ether;
  uint256 internal constant GLOBAL_LIMIT = 500_000 ether;

  address internal constant OWNER = address(0x0FFE);
  address internal constant USER = address(0xA11CE);
  address internal constant FPC_FUNDER = address(0xF9C);

  // Registration parameters wired into `registrationController`, the same schedule every deployment env carries.
  // The fee token is the portal underlying so registration deposits flow through the real pool. `FEE_BENEFICIARY` is
  // the registry's initial allowlisted funder (beneficiary id 0), the address a paid registration routes its share
  // of the fee to.
  address internal constant FEE_BENEFICIARY = address(0xD819);
  uint256 internal constant REGISTRATION_MIN = 10 ether;
  uint256 internal constant REGISTRATION_FEE = 5 ether;
  /// @dev The funder's share of `REGISTRATION_FEE`: what is left once the relayer's `REGISTRATION_SWEEP_FEE` cut
  ///      comes out. 5 charged, 0.5 to the relayer, 4.5 to the funder.
  uint256 internal constant REGISTRATION_FUNDER_CUT = REGISTRATION_FEE - REGISTRATION_SWEEP_FEE;

  /// @dev Zero by default so amount math in the broad suites stays flat; cut suites override it before setUp.
  uint256 internal fpcFundingCut;
  uint256 internal constant TEST_TEE_PK = 0xA11;
  address internal constant TEST_TEE_SIGNER = 0x563Bd9e11d18b6eA60c2f159F8D3062d30E8039e;

  // Halves of TEST_TEE_PUBLIC_KEY exposed as bytes32 since the new `registerTee` takes the
  // signing pubkey as separate X/Y inputs and derives the eth address from them.
  bytes32 internal constant TEST_TEE_PUBLIC_KEY_X =
    bytes32(0xf079ac6591f2736317e9e0ab6a723e25e29950c7a02a66bc96c4ae68044f42f5);
  bytes32 internal constant TEST_TEE_PUBLIC_KEY_Y =
    bytes32(0xea87d1bfc99f43744acc3ca0214a1ef7490186d03d92456224981469c432dfc5);
  bytes internal constant TEST_TEE_PUBLIC_KEY =
    hex"f079ac6591f2736317e9e0ab6a723e25e29950c7a02a66bc96c4ae68044f42f5ea87d1bfc99f43744acc3ca0214a1ef7490186d03d92456224981469c432dfc5";
  bytes32 internal constant TEST_ENC_PUB_KEY_X =
    bytes32(0xee9569836aa098c9a8cd87b6f27437ab7736022da38902400371a286f0a667f5);
  bytes32 internal constant TEST_ENC_PUB_KEY_Y =
    bytes32(0x5d3b9c0e4f7a2bd14e96f8c7a25b3df9e8c0a162b574d3f80a91cb3a78e6f124);
  bytes internal constant TEST_TEE_PCR0 =
    hex"0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30";

  event Initialized(bytes32 l2Portal);
  event Frozen(
    uint256 indexed checkpointNumber, uint256 indexed epochNumber, bytes32 archive, uint256 freezeCheckpointCount
  );
  event Deposit(bytes32 indexed recipientCommitment, uint256 amount, bytes32 key, uint256 index);
  event WithdrawFromAztec(address indexed recipient, uint256 amount);
  event TipReleased(address indexed to, uint256 amount);
  event TEEAdded(
    address indexed tee,
    bytes32 pubKeyX,
    bytes32 pubKeyY,
    bytes32 encPubKeyX,
    bytes32 encPubKeyY,
    bytes32 messageKey,
    uint256 index
  );
  event TEEPcr0Approved(bytes32 indexed pcr0Hash);
  event TEECACertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);

  address internal teeSigner;
  uint256 internal teePk;

  struct WithdrawParams {
    address recipient;
    uint256 amount;
    uint256 processorTip;
    uint256 proverTip;
    uint256 randomness;
    uint256 epochNumber;
    uint256 leafIndex;
    uint256 checkpointNumber;
    bytes32 archiveRoot;
    bytes32 withdrawalId;
  }

  function setUp() public virtual {
    underlying = new TestERC20("Test", "TST", address(this));
    rollup = new MockRollup();
    _setupOutbox();
    _setupInbox();
    registry = new MockRegistry();
    frozenNotesRefundVerifier = new MockProofVerifier();
    frozenDepositRefundVerifier = new MockProofVerifier();
    unprocessedDepositRefundVerifier = new MockProofVerifier();
    certManager = new MockCertManager();
    nitroValidator = new MockNitroValidator();

    _setCheckpoint(2);
    rollup.setProvenCheckpointNumber(DEFAULT_CHECKPOINT_NUMBER);
    rollup.setInbox(wiredInbox);
    rollup.setOutbox(wiredOutbox);
    registry.setCanonicalRollup(IHaveVersion(address(rollup)));
    registry.setRollup(ROLLUP_VERSION, IHaveVersion(address(rollup)));

    accountFactory = _deployAccountFactory();
    // These suites never resolve, so the resolver verifier is a mock.
    IVerifier mockResolverVerifier = IVerifier(address(new MockProofVerifier()));
    nameRegistry = new NameRegistry(OWNER, OWNER);
    sipaFactory = new SIPAFactory(OWNER);
    metadataRegistry = new AccountMetadataRegistry(nameRegistry);
    namePortal = new NamePortal(INameRegistry(address(nameRegistry)), IRegistry(address(registry)));
    resolver = new Resolver(nameRegistry, sipaFactory, mockResolverVerifier);
    // Payment policy lives in the controller: FEE_TOKEN/MIN/FEE and the beneficiary allowlist (FEE_BENEFICIARY is id
    // 0).
    registrationController = new RegistrationController(
      INameRegistry(address(nameRegistry)),
      sipaFactory,
      accountFactory,
      namePortal,
      IERC20OZ(address(underlying)),
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      FEE_BENEFICIARY
    );
    vm.startPrank(OWNER);
    nameRegistry.updateAccountMetadataRegistry(address(metadataRegistry));
    nameRegistry.updateResolver(address(resolver));
    nameRegistry.updateRegistrationController(address(registrationController));
    vm.stopPrank();
    pool = new Pool(IRollup(address(rollup)), OWNER, address(nameRegistry));
    // Each intent implementation carries this version's pool and its own sweep fee; the factory blesses the pair.
    depositSIPAImplementation = new DepositSIPA(IDepositPool(address(pool)), DEPOSIT_FEE);
    registrationSIPAImplementation = new RegistrationSIPA(IDepositPool(address(pool)), REGISTRATION_SWEEP_FEE);
    vm.startPrank(OWNER);
    sipaFactory.bless(address(depositSIPAImplementation));
    sipaFactory.bless(address(registrationSIPAImplementation));
    vm.stopPrank();
    portal = new OxidePortal(
      OWNER,
      address(pool),
      OxidePortal.FpcFunding({funder: FPC_FUNDER, cut: fpcFundingCut}),
      certManager,
      nitroValidator,
      IERC20(address(underlying)),
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposit: IVerifier(address(frozenDepositRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      }),
      RATE,
      GLOBAL_LIMIT
    );
    // Foundry's default zero basefee keeps the deposit gas leg off; tests that price it set vm.fee.
    ethUsdFeed = AggregatorV3Interface(address(new MockV3Aggregator(8, 2500e8)));
    depositSubsidyManager = new DepositSubsidyManager(OWNER, address(portal), ethUsdFeed, sipaFactory);
    withdrawalSubsidyManager = new WithdrawalSubsidyManager(OWNER, address(portal), ethUsdFeed);

    vm.prank(OWNER);
    pool.registerPortal(ITippedPortal(address(portal)));

    underlying.mint(USER, OxideConstants.TX_AMOUNT_CAP * 10);
    vm.prank(USER);
    underlying.approve(address(portal), type(uint256).max);
  }

  /// @dev The account factory the registry binds to. A placeholder here — the core suites never register, and a real
  ///      `OxideAccountFactory` would pull its WebAuthn dependency into the coverage compile. `RegistrationTestBase`
  ///      overrides this with a real factory (that suite is out of the coverage compile).
  function _deployAccountFactory() internal virtual returns (IOxideAccountFactory) {
    return IOxideAccountFactory(makeAddr("placeholderAccountFactory"));
  }

  function _setupOutbox() internal virtual {
    outbox = new MockOutbox();
    wiredOutbox = IOutbox(address(outbox));
  }

  /// @dev Runs after `rollup` exists so overrides can wire the real Inbox against it.
  function _setupInbox() internal virtual {
    inbox = new MockInbox();
    wiredInbox = IInbox(address(inbox));
  }

  modifier givenPortalIsInitialized() {
    _initialize();
    _;
  }

  modifier givenPortalIsFrozen() {
    _freezeAsOwner();
    _;
  }

  modifier givenRollupIsNonCanonical() {
    registry.setCanonicalRollup(IHaveVersion(address(0xBEEF)));
    _;
  }

  modifier givenTeeIsRegistered(string memory) {
    teeSigner = TEST_TEE_SIGNER;
    teePk = TEST_TEE_PK;
    _registerSigner();
    _;
  }

  function _initialize() internal {
    vm.prank(OWNER);
    portal.initialize(L2_PORTAL);
  }

  function _freezeAsOwner() internal {
    vm.prank(OWNER);
    portal.freeze();
  }

  function _registerSigner() internal {
    bytes32 userData =
      _registrationUserData(TEST_TEE_PUBLIC_KEY_X, TEST_TEE_PUBLIC_KEY_Y, TEST_ENC_PUB_KEY_X, TEST_ENC_PUB_KEY_Y);
    // Mock attestation layout: PCR0 (48 bytes) || user_data (32 bytes). The signing pubkey and
    // encryption pubkey live in `user_data` and are passed to `registerTee` directly, not embedded.
    bytes memory attestationTbs = bytes.concat(TEST_TEE_PCR0, abi.encodePacked(userData));

    vm.prank(OWNER);
    portal.approveTeePcr0(keccak256(TEST_TEE_PCR0));
    nitroValidator.setRegistrationPtrs(uint64(block.timestamp * 1000), 0, 48);
    portal.registerTee(
      attestationTbs, hex"1234", TEST_TEE_PUBLIC_KEY_X, TEST_TEE_PUBLIC_KEY_Y, TEST_ENC_PUB_KEY_X, TEST_ENC_PUB_KEY_Y
    );
  }

  /// @dev Mirrors `TEERegistrationLib.validateUserData` so tests can compute the expected
  ///      `user_data` for a given signing pubkey + P-256 encryption pubkey. The L1 eth address is
  ///      derived from the pubkey on registration and is NOT part of the preimage — see
  ///      `TEERegistrationLib.UserDataBinding`.
  function _registrationUserData(bytes32 _pubKeyX, bytes32 _pubKeyY, bytes32 _encPubKeyX, bytes32 _encPubKeyY)
    internal
    pure
    returns (bytes32)
  {
    return sha256(abi.encodePacked(bytes12("oxide-tee/v1"), _pubKeyX, _pubKeyY, _encPubKeyX, _encPubKeyY));
  }

  function _setCheckpoint(uint256 _epochNumber) internal {
    rollup.setCheckpoint(DEFAULT_CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, _epochNumber);
  }

  function _defaultWithdrawParams() internal pure returns (WithdrawParams memory p) {
    p = WithdrawParams({
      recipient: USER,
      amount: 75 ether,
      processorTip: 0,
      proverTip: 0,
      randomness: 0xDEC0DE,
      epochNumber: 9,
      leafIndex: 3,
      checkpointNumber: DEFAULT_CHECKPOINT_NUMBER,
      archiveRoot: DEFAULT_ARCHIVE_ROOT,
      withdrawalId: bytes32(uint256(0xDEADBEEF))
    });
  }

  function _contentHash(WithdrawParams memory p) internal pure returns (bytes32) {
    return Hash.sha256ToField(
      abi.encodeWithSignature(
        "tippedWithdraw(address,uint256,uint256,uint256,uint256)",
        p.recipient,
        p.amount,
        p.processorTip,
        p.proverTip,
        p.randomness
      )
    );
  }

  function _messageHash(WithdrawParams memory p) internal view returns (bytes32) {
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: L2_PORTAL, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(portal), chainId: block.chainid}),
      content: _contentHash(p)
    });
    return Hash.sha256ToField(message);
  }

  function _finalDigest(WithdrawParams memory p) internal view returns (bytes32) {
    return _teeWithdrawalFinalDigest(p.archiveRoot, p.withdrawalId, _messageHash(p));
  }

  function _frozenNotesRefundFinalDigest(WithdrawParams memory p, bytes32[] memory _nullifiers)
    internal
    view
    returns (bytes32)
  {
    bytes32[] memory publicInputs = _frozenNotesRefundPublicInputs(p.recipient, p.amount, p.processorTip, _nullifiers);
    return _teeFrozenNotesRefundFinalDigest(publicInputs);
  }

  function _teeWithdrawalFinalDigest(bytes32 _archiveRoot, bytes32 _withdrawalId, bytes32 _withdrawalHash)
    internal
    view
    returns (bytes32)
  {
    return sha256(
      abi.encodePacked(OxideConstants.TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED, _archiveRoot, _withdrawalId, _withdrawalHash)
    );
  }

  function _teeFrozenNotesRefundFinalDigest(bytes32[] memory _publicInputs) internal view returns (bytes32) {
    return sha256(abi.encodePacked(OxideConstants.TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND, _publicInputs));
  }

  function _frozenDepositRefundFinalDigest(WithdrawParams memory p, bytes32 _siloedNullifier)
    internal
    view
    returns (bytes32)
  {
    bytes32[] memory publicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, _siloedNullifier);
    return _teeFrozenDepositRefundFinalDigest(publicInputs);
  }

  function _teeFrozenDepositRefundFinalDigest(bytes32[] memory _publicInputs) internal view returns (bytes32) {
    return sha256(abi.encodePacked(OxideConstants.TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND, _publicInputs));
  }

  function _content(WithdrawParams memory p) internal pure returns (IOxidePortal.WithdrawContent memory) {
    return IOxidePortal.WithdrawContent({
      recipient: p.recipient,
      amount: p.amount,
      processorTip: p.processorTip,
      proverTip: p.proverTip,
      randomness: p.randomness
    });
  }

  function _withdraw(WithdrawParams memory p, bytes32[] memory _path, bytes memory _signature) internal {
    portal.withdraw(
      IOxidePortal.WithdrawArgs({
        content: _content(p),
        epochNumber: p.epochNumber,
        numCheckpointsInEpoch: 1,
        leafIndex: p.leafIndex,
        path: _path,
        checkpointNumber: p.checkpointNumber,
        withdrawalId: p.withdrawalId,
        teeSignature: _signature
      })
    );
  }

  function _withdrawWithCheckpoint(
    WithdrawParams memory p,
    bytes32[] memory _path,
    uint256 _checkpointNumber,
    bytes memory _signature
  ) internal {
    portal.withdraw(
      IOxidePortal.WithdrawArgs({
        content: _content(p),
        epochNumber: p.epochNumber,
        numCheckpointsInEpoch: 1,
        leafIndex: p.leafIndex,
        path: _path,
        checkpointNumber: _checkpointNumber,
        withdrawalId: p.withdrawalId,
        teeSignature: _signature
      })
    );
  }

  /// @dev `withdraw` with caller-chosen consume depth and leaf index, for freeze-epoch scenarios that cap
  ///      the depth at the freeze checkpoint count.
  function _withdrawFrozen(
    WithdrawParams memory p,
    uint256 _numCheckpointsInEpoch,
    uint256 _leafIndex,
    bytes32[] memory _path,
    bytes memory _signature
  ) internal {
    portal.withdraw(
      IOxidePortal.WithdrawArgs({
        content: _content(p),
        epochNumber: p.epochNumber,
        numCheckpointsInEpoch: _numCheckpointsInEpoch,
        leafIndex: _leafIndex,
        path: _path,
        checkpointNumber: p.checkpointNumber,
        withdrawalId: p.withdrawalId,
        teeSignature: _signature
      })
    );
  }

  function _refundFrozenNotes(
    WithdrawParams memory p,
    bytes32[] memory _nullifiers,
    bytes memory _proof,
    bytes memory _signature
  ) internal {
    portal.refundFrozenNotes(
      IOxidePortal.RefundFrozenNotesArgs({
        recipient: p.recipient,
        amount: p.amount,
        processorTip: p.processorTip,
        nullifiers: _nullifiers,
        proof: _proof,
        teeSignature: _signature
      })
    );
  }

  function _refundFrozenDeposit(
    WithdrawParams memory p,
    bytes32 _siloedNullifier,
    bytes memory _proof,
    bytes memory _signature
  ) internal {
    portal.refundFrozenDeposit(
      IOxidePortal.RefundFrozenDepositArgs({
        recipient: p.recipient,
        amount: p.amount,
        processorTip: p.processorTip,
        siloedNullifier: _siloedNullifier,
        proof: _proof,
        teeSignature: _signature
      })
    );
  }

  function _refundUnprocessedDeposit(
    WithdrawParams memory p,
    bytes32 _siloedNullifier,
    bytes32 _unprocessedMsgHash,
    uint256 _messageLeafIndex,
    bytes32[] memory _inboxSiblingPath,
    bytes memory _proof,
    bytes memory _signature
  ) internal {
    portal.refundUnprocessedDeposit(
      IOxidePortal.RefundUnprocessedDepositArgs({
        recipient: p.recipient,
        amount: p.amount,
        processorTip: p.processorTip,
        siloedNullifier: _siloedNullifier,
        messageHash: _unprocessedMsgHash,
        messageLeafIndex: _messageLeafIndex,
        inboxSiblingPath: _inboxSiblingPath,
        proof: _proof,
        teeSignature: _signature
      })
    );
  }

  function _frozenNotesRefundPublicInputs(
    address _recipient,
    uint256 _amount,
    uint256 _processorTip,
    bytes32[] memory _nullifiers
  ) internal view returns (bytes32[] memory) {
    bytes32[] memory publicInputs = new bytes32[](OxideConstants.FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(portal.ROLLUP_VERSION());
    publicInputs[2] = bytes32(uint256(uint160(address(portal))));
    publicInputs[3] = portal.$l2Portal();
    publicInputs[4] = portal.$freezeArchive();
    publicInputs[5] = bytes32(_amount);
    publicInputs[6] = bytes32(_processorTip);
    publicInputs[7] = bytes32(uint256(uint160(_recipient)));

    for (uint256 i = 0; i < _nullifiers.length; i++) {
      publicInputs[i + 8] = _nullifiers[i];
    }

    return publicInputs;
  }

  function _frozenDepositRefundPublicInputs(
    address _recipient,
    uint256 _amount,
    uint256 _processorTip,
    bytes32 _siloedNullifier
  ) internal view returns (bytes32[] memory) {
    bytes32[] memory publicInputs = new bytes32[](OxideConstants.FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(portal.ROLLUP_VERSION());
    publicInputs[2] = bytes32(uint256(uint160(address(portal))));
    publicInputs[3] = portal.$freezeArchive();
    publicInputs[4] = bytes32(_amount);
    publicInputs[5] = bytes32(_processorTip);
    publicInputs[6] = bytes32(uint256(uint160(_recipient)));
    publicInputs[7] = _siloedNullifier;
    return publicInputs;
  }

  function _unprocessedDepositRefundPublicInputs(
    address _recipient,
    uint256 _amount,
    uint256 _processorTip,
    bytes32 _unprocessedMsgHash,
    uint256 _messageLeafIndex,
    bytes32 _siloedNullifier
  ) internal view returns (bytes32[] memory) {
    bytes32[] memory publicInputs = new bytes32[](OxideConstants.UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(portal.ROLLUP_VERSION());
    publicInputs[2] = bytes32(uint256(uint160(address(portal))));
    publicInputs[3] = portal.$freezeArchive();
    publicInputs[4] = bytes32(_amount);
    publicInputs[5] = bytes32(_processorTip);
    publicInputs[6] = bytes32(uint256(uint160(_recipient)));
    publicInputs[7] = _unprocessedMsgHash;
    publicInputs[8] = bytes32(_messageLeafIndex);
    publicInputs[9] = _siloedNullifier;
    return publicInputs;
  }

  function _unprocessedDepositRefundFinalDigest(
    WithdrawParams memory p,
    bytes32 _unprocessedMsgHash,
    uint256 _messageLeafIndex,
    bytes32 _siloedNullifier
  ) internal view returns (bytes32) {
    bytes32[] memory publicInputs = _unprocessedDepositRefundPublicInputs(
      p.recipient, p.amount, p.processorTip, _unprocessedMsgHash, _messageLeafIndex, _siloedNullifier
    );
    return _teeUnprocessedDepositRefundFinalDigest(publicInputs);
  }

  function _teeUnprocessedDepositRefundFinalDigest(bytes32[] memory _publicInputs) internal view returns (bytes32) {
    return sha256(abi.encodePacked(OxideConstants.TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND, _publicInputs));
  }

  function _signTee(uint256 _pk, bytes32 _digest) internal pure returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(_pk, _digest);
    return abi.encodePacked(r, s, v);
  }

  function _dummyPath() internal pure returns (bytes32[] memory path) {
    path = new bytes32[](4);
    path[0] = bytes32(uint256(0x1111));
    path[1] = bytes32(uint256(0x2222));
    path[2] = bytes32(uint256(0x3333));
    path[3] = bytes32(uint256(0x4444));
  }

  /// @dev A path of `_length` sibling hashes. The mock outbox ignores the path, so any length works and the
  ///      length alone is what the reward context carries to the subsidy manager.
  function _pathOfLength(uint256 _length) internal pure returns (bytes32[] memory path) {
    path = new bytes32[](_length);
    for (uint256 i = 0; i < _length; i++) {
      // A real sibling is a hash, so keep every byte non-zero — calldata gas depends on it.
      path[i] = keccak256(abi.encode("sibling", i));
    }
  }

  /// @dev Build a `Pool.ProcessWithdrawalRequest` for the default test portal: a `withdraw` `processData` blob
  ///      the Pool forwards to `OxidePortal.processWithdrawal`, plus the matching `RewardContext` so the Pool's
  ///      context-match check passes.
  function _buildWithdrawal(
    address _recipient,
    uint256 _amount,
    uint256 _processorTip,
    uint256 _proverTip,
    bytes32 _withdrawalId,
    uint256 _seed
  ) internal view returns (Pool.ProcessWithdrawalRequest memory request) {
    return _buildWithdrawal(_recipient, _amount, _processorTip, _proverTip, _withdrawalId, _seed, _dummyPath());
  }

  function _buildWithdrawal(
    address _recipient,
    uint256 _amount,
    uint256 _processorTip,
    uint256 _proverTip,
    bytes32 _withdrawalId,
    uint256 _seed,
    bytes32[] memory _path
  ) internal view returns (Pool.ProcessWithdrawalRequest memory request) {
    return _buildWithdrawal(_recipient, _amount, _processorTip, _proverTip, _withdrawalId, _seed, _path, teePk);
  }

  /// @dev `_teePk` signs the finalisation digest. Passing a key the Portal does not know builds a withdrawal
  ///      that reverts late, after the Portal did nearly all of its work.
  function _buildWithdrawal(
    address _recipient,
    uint256 _amount,
    uint256 _processorTip,
    uint256 _proverTip,
    bytes32 _withdrawalId,
    uint256 _seed,
    bytes32[] memory _path,
    uint256 _teePk
  ) internal view returns (Pool.ProcessWithdrawalRequest memory request) {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.recipient = _recipient;
    p.amount = _amount;
    p.processorTip = _processorTip;
    p.proverTip = _proverTip;
    p.withdrawalId = _withdrawalId;
    p.randomness = _seed;

    IOxidePortal.WithdrawArgs memory args = IOxidePortal.WithdrawArgs({
      content: _content(p),
      epochNumber: p.epochNumber,
      numCheckpointsInEpoch: 1,
      leafIndex: p.leafIndex,
      path: _path,
      checkpointNumber: p.checkpointNumber,
      withdrawalId: p.withdrawalId,
      teeSignature: _signTee(_teePk, _finalDigest(p))
    });

    request = Pool.ProcessWithdrawalRequest({
      processData: abi.encodePacked(IOxidePortal.withdraw.selector, abi.encode(args)),
      subsidyContext: ITippedPortal.RewardContext({
        operationSelector: IOxidePortal.withdraw.selector,
        epochNumber: p.epochNumber,
        messageLeafIndex: p.leafIndex,
        pathLength: _path.length,
        tip: p.processorTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalWithdrawPolicyData({
            recipient: p.recipient, recipientAmount: p.amount - p.processorTip - p.proverTip
          })
        )
      })
    });
  }

  /// @dev Build a `Pool.ProcessWithdrawalRequest` for a frozen-notes refund, the refund twin of
  ///      `_buildWithdrawal`. Call only on a frozen portal: the TEE digest signs the freeze archive and the
  ///      context reports the freeze epoch.
  function _buildRefundFrozenNotes(
    address _recipient,
    uint256 _amount,
    uint256 _processorTip,
    bytes32[] memory _nullifiers,
    bytes memory _proof
  ) internal view returns (Pool.ProcessWithdrawalRequest memory request) {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.recipient = _recipient;
    p.amount = _amount;
    p.processorTip = _processorTip;

    IOxidePortal.RefundFrozenNotesArgs memory args = IOxidePortal.RefundFrozenNotesArgs({
      recipient: _recipient,
      amount: _amount,
      processorTip: _processorTip,
      nullifiers: _nullifiers,
      proof: _proof,
      teeSignature: _signTee(teePk, _frozenNotesRefundFinalDigest(p, _nullifiers))
    });

    request = Pool.ProcessWithdrawalRequest({
      processData: abi.encodePacked(IOxidePortal.refundFrozenNotes.selector, abi.encode(args)),
      subsidyContext: ITippedPortal.RewardContext({
        operationSelector: IOxidePortal.refundFrozenNotes.selector,
        epochNumber: portal.$freezeEpochNumber(),
        messageLeafIndex: 0,
        pathLength: 0,
        tip: _processorTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalRefundFrozenNotesPolicyData({
            recipient: _recipient, recipientAmount: _amount - _processorTip, frozenNoteCount: _nullifiers.length
          })
        )
      })
    });
  }
}
