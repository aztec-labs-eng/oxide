// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {OxideAccount} from "@periphery/OxideAccount.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {OxidePaymaster} from "@periphery/OxidePaymaster.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IAccountRegistry} from "@periphery/interfaces/IAccountRegistry.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Execution} from "@openzeppelin/contracts/interfaces/draft-IERC7579.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @notice Registration by deposit, end to end through the real `EntryPoint.handleOps`: fund the predicted 4337
///         account with the fee token, then one sponsored UserOp deploys the account, registers the name, pays the
///         operator fee, bridges the remainder through the real Pool + Portal rail, installs the first r1 key, and
///         writes account data — atomically. Revert paths must roll the whole call phase back so the funds stay in
///         the account for a corrected retry.
contract RegisterByDepositTest is OxidePortalBase {
  using MessageHashUtils for bytes32;

  // secp256r1 group order, for generating a valid r1 auth key.
  uint256 internal constant P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551;

  /// @dev The account implementation pins the canonical v0.8 EntryPoint address; the suite deploys the real
  ///      EntryPoint there.
  address internal constant ENTRYPOINT = 0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108;

  uint256 internal constant REGISTRATION_MIN = 10e18;
  uint256 internal constant REGISTRATION_FEE = 1e18;
  uint256 internal constant FUNDING = 25e18;
  uint48 internal constant VALID_UNTIL = 2_000_000_000;

  bytes32 internal constant NAME_HASH = keccak256("namehash(alice.oxide.eth)");
  bytes32 internal constant NAME_HASH_2 = keccak256("namehash(alice2.oxide.eth)");
  bytes32 internal constant RECIPIENT_COMMITMENT = keccak256("recipient-commitment");
  bytes32 internal constant USER_L2_ADDRESS = keccak256("user-l2-address");
  bytes32 internal constant DEPOSIT_EVENT_SIG = keccak256("Deposit(bytes32,uint256,bytes32,uint256)");

  // Mirror of the AccountRegistry's private EIP-712 constants.
  bytes32 internal constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");
  bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

  EntryPoint internal entryPoint;
  OxideAccountFactory internal factory;
  OxidePaymaster internal paymaster;
  RegistrationController internal controller;
  DepositFeeStore internal feeStore;
  uint256 internal depositFee;

  address internal domainOwner;
  uint256 internal domainOwnerKey;
  address internal sponsor;
  uint256 internal sponsorKey;
  address internal bundler = makeAddr("bundler");
  address internal feeRecipient = makeAddr("fpcFunderStandIn");
  address internal resolver = makeAddr("resolver");

  address internal bootstrap;
  uint256 internal bootstrapKey;
  address internal account;
  Vm.Wallet internal userK1;
  uint256 internal p256Key;
  OxideAccount.R1Key internal r1Key;

  uint256 internal nextDomainNonce = 1000;

  function setUp() public override {
    super.setUp();
    _initialize();

    // The canonical EntryPoint, at the address the account implementation pins.
    deployCodeTo("EntryPoint.sol:EntryPoint", ENTRYPOINT);
    entryPoint = EntryPoint(payable(ENTRYPOINT));

    factory = new OxideAccountFactory();
    (bootstrap, bootstrapKey) = makeAddrAndKey("bootstrap");
    account = factory.predictAccountAddress(bootstrap);
    userK1 = vm.createWallet("user-k1");
    p256Key = uint256(keccak256("p256-key")) % P256_N;
    (uint256 qx, uint256 qy) = vm.publicKeyP256(p256Key);
    r1Key = OxideAccount.R1Key({qx: bytes32(qx), qy: bytes32(qy)});

    (sponsor, sponsorKey) = makeAddrAndKey("sponsor");
    paymaster = new OxidePaymaster(IEntryPoint(ENTRYPOINT), sponsor, bundler);
    vm.deal(address(this), 1 ether);
    paymaster.deposit{value: 1 ether}();

    // Re-key the domain owner so the suite can sign NameClaims.
    (domainOwner, domainOwnerKey) = makeAddrAndKey("domainOwner");
    vm.prank(OWNER);
    accountRegistry.transferDomainOwnership(domainOwner);

    feeStore = new DepositFeeStore();
    depositFee = feeStore.depositFee(IERC20(address(underlying)));
    // Dedicated, never-funded manager: quotes a zero subsidy, so registration deposits draw nothing.
    DepositSubsidyManager dedicatedSubsidyManager = new DepositSubsidyManager(
      OWNER, address(portal), AggregatorV3Interface(address(new MockV3Aggregator(8, 2500e8)))
    );
    controller = new RegistrationController(
      IAccountRegistry(address(accountRegistry)),
      IDepositPool(address(pool)),
      IERC20(address(underlying)),
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      address(dedicatedSubsidyManager),
      address(feeStore),
      feeRecipient
    );
    vm.prank(domainOwner);
    accountRegistry.setRegistrationController(address(controller));

    // The user's only on-chain act: fund the predicted account address with the fee token.
    underlying.mint(account, FUNDING);
  }

  // ─── the happy path ───

  function test_signupOpRegistersDepositsAndInstallsKey() external {
    vm.recordLogs();
    _handleOp(_signupOp(FUNDING, NAME_HASH, nextDomainNonce++));

    // Account deployed, record complete.
    assertGt(account.code.length, 0, "account not deployed");
    AccountRegistry.User memory user = accountRegistry.getUser(account);
    assertEq(user.nameHash, NAME_HASH);
    assertEq(user.l2Address, USER_L2_ADDRESS);
    assertEq(user.rollupVersion, ROLLUP_VERSION);
    assertEq(user.publicKey.x, userK1.publicKeyX);
    assertEq(user.publicKey.y, userK1.publicKeyY);
    assertEq(accountRegistry.userByNameHash(NAME_HASH), account);
    assertTrue(accountRegistry.usedDomainOwnerNonces(nextDomainNonce - 1), "NameClaim nonce not burned");

    // Fee split: the registration fee plus the pool's deposit fee (fee recipient doubles as the relayer).
    assertEq(underlying.balanceOf(feeRecipient), REGISTRATION_FEE + depositFee);
    // The remainder landed in the portal, credited to the recipient commitment.
    assertEq(underlying.balanceOf(address(portal)), FUNDING - REGISTRATION_FEE - depositFee);
    assertEq(underlying.balanceOf(account), 0);
    assertEq(underlying.balanceOf(address(controller)), 0);
    _assertDepositEmitted(RECIPIENT_COMMITMENT, FUNDING - REGISTRATION_FEE - depositFee);

    // The rest of the batch ran: first r1 key installed, account data written.
    OxideAccount deployed = OxideAccount(payable(account));
    assertEq(deployed.getAuthKeys().length, 1);
    assertEq(deployed.getAuthKeys()[0].key.qx, r1Key.qx);
    assertEq(deployed.getData(keccak256("xmtp")), "alice.xmtp");
  }

  // ─── revert paths: call phase rolls back, funds stay, a corrected retry succeeds ───

  function test_nameTakenRollsBackAndFreshClaimRetries() external {
    _claimNameThroughLegacySignup(NAME_HASH);

    _handleOp(_signupOp(FUNDING, NAME_HASH, nextDomainNonce++));

    // The call phase reverted: account deployed (init phase), but no record, no fee, and the tokens untouched.
    assertGt(account.code.length, 0, "account not deployed");
    assertEq(accountRegistry.getUser(account).nameHash, bytes32(0));
    assertEq(underlying.balanceOf(account), FUNDING);
    assertEq(underlying.balanceOf(feeRecipient), 0);
    assertEq(OxideAccount(payable(account)).getAuthKeys().length, 0);

    // A corrected retry with a fresh NameClaim goes through.
    _handleOp(_signupOp(FUNDING, NAME_HASH_2, nextDomainNonce++));
    assertEq(accountRegistry.userByNameHash(NAME_HASH_2), account);
    assertEq(underlying.balanceOf(account), 0);
  }

  function test_belowFloorRollsBackAndCorrectedAmountRetries() external {
    _handleOp(_signupOp(REGISTRATION_MIN + REGISTRATION_FEE - 1, NAME_HASH, nextDomainNonce++));

    assertEq(accountRegistry.getUser(account).nameHash, bytes32(0));
    assertEq(underlying.balanceOf(account), FUNDING);
    assertEq(underlying.balanceOf(feeRecipient), 0);

    _handleOp(_signupOp(FUNDING, NAME_HASH, nextDomainNonce++));
    assertEq(accountRegistry.userByNameHash(NAME_HASH), account);
  }

  function test_secondRegistrationForSameAccountRollsBack() external {
    _handleOp(_signupOp(FUNDING, NAME_HASH, nextDomainNonce++));
    assertEq(accountRegistry.userByNameHash(NAME_HASH), account);

    // A second registration op (fresh name, fresh claim) reverts on `UserAlreadyExists` in the call phase. The
    // first op installed the r1 key, so this one is signed by it, not by the retired bootstrap key.
    underlying.mint(account, FUNDING);
    PackedUserOperation memory op = _signupOp(FUNDING, NAME_HASH_2, nextDomainNonce++);
    op.signature = _r1Signature(entryPoint.getUserOpHash(op));
    _handleOp(op);

    assertEq(accountRegistry.userByNameHash(NAME_HASH_2), address(0));
    assertEq(accountRegistry.getUser(account).nameHash, NAME_HASH, "original record must be untouched");
    assertEq(underlying.balanceOf(account), FUNDING);
    assertEq(underlying.balanceOf(feeRecipient), REGISTRATION_FEE + depositFee, "no second fee charged");
  }

  // ─── op construction ───

  /// @dev The full signup batch: approve the controller, register + deposit, install the first r1 key, and write
  ///      the xmtp handle — one atomic sponsored op signed by the bootstrap key.
  function _signupOp(uint256 _amount, bytes32 _nameHash, uint256 _domainNonce)
    internal
    view
    returns (PackedUserOperation memory op)
  {
    IAccountRegistry.RegistrationRecord memory record = IAccountRegistry.RegistrationRecord({
      nameHash: _nameHash,
      l2Address: USER_L2_ADDRESS,
      rollupVersion: ROLLUP_VERSION,
      publicKey: IAccountRegistry.K1Point(userK1.publicKeyX, userK1.publicKeyY),
      resolver: resolver,
      recipientCommitment: RECIPIENT_COMMITMENT
    });
    IAccountRegistry.DomainAuth memory domainAuth =
      _domainAuth(_nameHash, account, _domainNonce, block.timestamp + 1 days);

    Execution[] memory calls = new Execution[](4);
    calls[0] = Execution({
      target: address(underlying), value: 0, callData: abi.encodeCall(IERC20.approve, (address(controller), _amount))
    });
    calls[1] = Execution({
      target: address(controller),
      value: 0,
      callData: abi.encodeCall(RegistrationController.registerAndDeposit, (_amount, record, domainAuth))
    });
    calls[2] = Execution({
      target: account, value: 0, callData: abi.encodeCall(OxideAccount.addAuthKey, (r1Key, "passkey:alice"))
    });
    calls[3] = Execution({
      target: account,
      value: 0,
      callData: abi.encodeCall(OxideAccount.setData, (keccak256("xmtp"), bytes("alice.xmtp")))
    });
    // ERC-7821 single-batch mode.
    bytes32 mode = bytes32(uint256(0x01) << 248);

    op.sender = account;
    op.nonce = entryPoint.getNonce(account, 0);
    if (account.code.length == 0) {
      op.initCode = abi.encodePacked(address(factory), abi.encodeCall(OxideAccountFactory.deploy, (bootstrap)));
    }
    op.callData = abi.encodeCall(ERC7821.execute, (mode, abi.encode(calls)));
    op.accountGasLimits = bytes32((uint256(1_500_000) << 128) | 4_000_000);
    op.preVerificationGas = 100_000;
    // Zero fees: the paymaster still validates, but no ETH moves — gas pricing is not under test here.
    op.gasFees = bytes32(0);
    _sponsorAndSign(op);
  }

  /// @dev Fills the paymaster sponsorship (sponsor signs over the gas header + validity window) and then the
  ///      account signature (bootstrap k1 over the v0.8 userOpHash).
  function _sponsorAndSign(PackedUserOperation memory op) internal view {
    bytes memory header = abi.encodePacked(address(paymaster), uint128(300_000), uint128(50_000));
    op.paymasterAndData = header;
    bytes32 sponsorDigest = paymaster.getHash(op, VALID_UNTIL, 0).toEthSignedMessageHash();
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(sponsorKey, sponsorDigest);
    op.paymasterAndData = bytes.concat(header, abi.encodePacked(VALID_UNTIL, uint48(0), r, s, v));

    (v, r, s) = vm.sign(bootstrapKey, entryPoint.getUserOpHash(op));
    op.signature = abi.encodePacked(r, s, v);
  }

  /// @dev Submits the op from the allow-listed bundler. `handleOps` reverting here means a validation failure —
  ///      call-phase reverts do NOT bubble up, they roll back the call and emit a failed `UserOperationEvent`.
  function _handleOp(PackedUserOperation memory op) internal {
    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0] = op;
    vm.prank(bundler, bundler);
    entryPoint.handleOps(ops, payable(bundler));
  }

  // ─── helpers ───

  /// @dev A minimal valid WebAuthn assertion by the installed r1 key (index 0) over `challenge`, in the account's
  ///      UserOp signature encoding.
  function _r1Signature(bytes32 challenge) internal view returns (bytes memory) {
    WebAuthn.WebAuthnAuth memory auth;
    auth.clientDataJSON =
      string.concat('{"type":"webauthn.get","challenge":"', Base64.encodeURL(abi.encodePacked(challenge)), '"}');
    auth.typeIndex = 1;
    auth.challengeIndex = 23;
    auth.authenticatorData = abi.encodePacked(keccak256("rpIdHash"), bytes1(0x01), bytes4(0));

    bytes32 messageHash = sha256(abi.encodePacked(auth.authenticatorData, sha256(bytes(auth.clientDataJSON))));
    (bytes32 r, bytes32 s) = vm.signP256(p256Key, messageHash);
    if (uint256(s) > P256_N / 2) {
      s = bytes32(P256_N - uint256(s));
    }
    // `tryDecodeAuth` reads the struct tuple directly, so encode the fields flat and prefix the key index.
    bytes memory encodedAuth =
      abi.encode(r, s, auth.challengeIndex, auth.typeIndex, auth.authenticatorData, auth.clientDataJSON);
    return abi.encodePacked(bytes32(0), encodedAuth);
  }

  function _domainAuth(bytes32 _nameHash, address _userAddress, uint256 _nonce, uint256 _deadline)
    internal
    view
    returns (IAccountRegistry.DomainAuth memory)
  {
    bytes32 domainSeparator = keccak256(
      abi.encode(
        EIP712_DOMAIN_TYPEHASH,
        keccak256(bytes("Oxide AccountRegistry")),
        keccak256(bytes("1")),
        block.chainid,
        address(accountRegistry)
      )
    );
    bytes32 structHash = keccak256(abi.encode(NAME_CLAIM_TYPEHASH, _nameHash, _userAddress, _nonce, _deadline));
    bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(domainOwnerKey, digest);
    return IAccountRegistry.DomainAuth({nonce: _nonce, deadline: _deadline, signature: abi.encodePacked(r, s, v)});
  }

  /// @dev Claims `_nameHash` for another wallet through the still-live `userSignup` path.
  function _claimNameThroughLegacySignup(bytes32 _nameHash) internal {
    address other = makeAddr("other");
    AccountRegistry.User memory user = AccountRegistry.User({
      nameHash: _nameHash,
      l2Address: keccak256("other-l2-address"),
      rollupVersion: ROLLUP_VERSION,
      publicKey: IAccountRegistry.K1Point(userK1.publicKeyX, userK1.publicKeyY),
      resolver: resolver
    });
    IAccountRegistry.DomainAuth memory domainAuth =
      _domainAuth(_nameHash, other, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(other);
    accountRegistry.userSignup(user, domainAuth);
  }

  /// @dev The portal must have emitted a `Deposit` for `_recipientCommitment` crediting `_amount`.
  function _assertDepositEmitted(bytes32 _recipientCommitment, uint256 _amount) internal {
    Vm.Log[] memory logs = vm.getRecordedLogs();
    for (uint256 i = 0; i < logs.length; i++) {
      if (logs[i].emitter == address(portal) && logs[i].topics[0] == DEPOSIT_EVENT_SIG) {
        assertEq(logs[i].topics[1], _recipientCommitment, "deposit credited to wrong commitment");
        (uint256 amount,,) = abi.decode(logs[i].data, (uint256, bytes32, uint256));
        assertEq(amount, _amount, "deposit credited wrong amount");
        return;
      }
    }
    revert("no Deposit event from the portal");
  }
}
