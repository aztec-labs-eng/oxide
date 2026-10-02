// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {OxidePortal} from "@core/OxidePortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Inbox} from "@aztec/core/messagebridge/Inbox.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";
import {IZKPassportCredentials} from "@core/interfaces/IZKPassportCredentials.sol";
import {ZKPassportCredentials} from "@zkpassport-credentials/ZKPassportCredentials.sol";
import {PolicyEvaluatorV1} from "@zkpassport-credentials/PolicyEvaluatorV1.sol";
import {IRootVerifier} from "@registry/IRootVerifier.sol";
import {NullifierType} from "@registry/lib/Types.sol";

abstract contract VerifiedTierBase is OxidePortalBase {
  address internal constant MAINNET_ZKPASSPORT_ROOT_VERIFIER = 0x1D000001000EFD9a6371f4d90bB8920D5431c0D8;
  uint256 internal constant VERIFIED_TX_CAP = 25_000 ether;
  uint64 internal constant CREDENTIAL_DURATION = 30 days;

  address internal constant POLICY_OWNER = address(0x9011C7);
  address internal constant VERIFIED_USER = address(0xB0B);

  ZKPassportCredentials internal credentials;
  uint256 internal policyId;

  function _verifiedTier() internal override returns (OxidePortal.VerifiedTier memory) {
    PolicyEvaluatorV1 evaluator =
      new PolicyEvaluatorV1(IRootVerifier(MAINNET_ZKPASSPORT_ROOT_VERIFIER), false, NullifierType.SALTED_NULLIFIER);
    credentials = new ZKPassportCredentials("zk.money", POLICY_OWNER, evaluator);

    string[] memory none = new string[](0);
    PolicyEvaluatorV1.PolicyRequirements memory requirements;
    requirements.minAge = 18;
    requirements.sanctionsMode = PolicyEvaluatorV1.SanctionsMode.STRICT;
    requirements.includedNationalities = none;
    requirements.excludedNationalities = none;

    vm.prank(POLICY_OWNER);
    policyId = credentials.createPolicy(
      bytes32("oxide-verified-deposit"), abi.encode(requirements), CREDENTIAL_DURATION, "", true, true, true, false
    );

    return OxidePortal.VerifiedTier({
      credentials: IZKPassportCredentials(address(credentials)), policyId: policyId, txCap: VERIFIED_TX_CAP
    });
  }

  function _issueCredential(address _wallet) internal {
    vm.prank(POLICY_OWNER);
    credentials.ownerIssue(_wallet, policyId);
  }

  function _fund(address _wallet, uint256 _amount) internal {
    underlying.mint(_wallet, _amount);
    vm.prank(_wallet);
    underlying.approve(address(portal), type(uint256).max);
  }
}

contract OxidePortalDepositVerifiedTest is VerifiedTierBase {
  bytes32 internal constant COMMITMENT = bytes32(uint256(0xDEADBEEF));

  function test_GivenNoCredential_WhenDepositVerifiedIsCalled() external givenPortalIsInitialized {
    _fund(VERIFIED_USER, VERIFIED_TX_CAP);
    vm.expectRevert(Errors.OxidePortal__NotVerified.selector);
    vm.prank(VERIFIED_USER);
    portal.depositVerified(COMMITMENT, 10 ether);
  }

  function test_GivenExpiredCredential_WhenDepositVerifiedIsCalled() external givenPortalIsInitialized {
    _fund(VERIFIED_USER, VERIFIED_TX_CAP);
    _issueCredential(VERIFIED_USER);
    vm.warp(block.timestamp + CREDENTIAL_DURATION + 1);
    vm.expectRevert(Errors.OxidePortal__NotVerified.selector);
    vm.prank(VERIFIED_USER);
    portal.depositVerified(COMMITMENT, 10 ether);
  }

  function test_GivenBannedWallet_WhenDepositVerifiedIsCalled() external givenPortalIsInitialized {
    _fund(VERIFIED_USER, VERIFIED_TX_CAP);
    _issueCredential(VERIFIED_USER);
    vm.prank(POLICY_OWNER);
    credentials.ban(VERIFIED_USER, policyId);
    vm.expectRevert(Errors.OxidePortal__NotVerified.selector);
    vm.prank(VERIFIED_USER);
    portal.depositVerified(COMMITMENT, 10 ether);
  }

  function test_GivenAmountAboveVerifiedCap_WhenDepositVerifiedIsCalled() external givenPortalIsInitialized {
    _fund(VERIFIED_USER, VERIFIED_TX_CAP + 1);
    _issueCredential(VERIFIED_USER);
    vm.expectRevert(Errors.Caps__VerifiedTxLimitSurpassed.selector);
    vm.prank(VERIFIED_USER);
    portal.depositVerified(COMMITMENT, VERIFIED_TX_CAP + 1);
  }

  function test_GivenCredential_WhenPlainDepositExceedsBaseCap() external givenPortalIsInitialized {
    _fund(VERIFIED_USER, VERIFIED_TX_CAP);
    _issueCredential(VERIFIED_USER);
    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    vm.prank(VERIFIED_USER);
    portal.deposit(COMMITMENT, OxideConstants.TX_AMOUNT_CAP + 1);
  }

  function test_GivenSmallAmount_WhenDepositVerifiedIsCalled() external givenPortalIsInitialized {
    _assertSplit(100 ether, 1);
  }

  function test_GivenExactMultipleOfBaseCap_WhenDepositVerifiedIsCalled() external givenPortalIsInitialized {
    _assertSplit(2 * OxideConstants.TX_AMOUNT_CAP, 2);
  }

  function test_GivenVerifiedCap_WhenDepositVerifiedIsCalled() external givenPortalIsInitialized {
    _assertSplit(VERIFIED_TX_CAP, 10);
  }

  function test_GivenBucketExhausted_WhenDepositVerifiedIsCalled() external givenPortalIsInitialized {
    uint256 deposits = GLOBAL_LIMIT / VERIFIED_TX_CAP;
    _fund(VERIFIED_USER, (deposits + 1) * VERIFIED_TX_CAP);
    _issueCredential(VERIFIED_USER);
    for (uint256 i = 0; i < deposits; i++) {
      vm.prank(VERIFIED_USER);
      portal.depositVerified(COMMITMENT, VERIFIED_TX_CAP);
    }
    vm.expectRevert(Errors.Caps__GlobalLimitSurpassed.selector);
    vm.prank(VERIFIED_USER);
    portal.depositVerified(COMMITMENT, VERIFIED_TX_CAP);
  }

  function _assertSplit(uint256 _amount, uint256 _expectedMessages) internal {
    _fund(VERIFIED_USER, _amount);
    _issueCredential(VERIFIED_USER);

    vm.prank(VERIFIED_USER);
    (uint256 credited, uint256 messageCount) = portal.depositVerified(COMMITMENT, _amount);

    assertEq(credited, _amount);
    assertEq(messageCount, _expectedMessages);
    assertEq(inbox.callCount(), _expectedMessages);
    assertEq(underlying.balanceOf(address(portal)), _amount);
    assertEq(portal.getCurrentAvailable(), GLOBAL_LIMIT - _amount);

    uint256 total;
    for (uint256 i = 0; i < _expectedMessages; i++) {
      uint256 expected = i + 1 < _expectedMessages
        ? OxideConstants.TX_AMOUNT_CAP
        : _amount - (_expectedMessages - 1) * OxideConstants.TX_AMOUNT_CAP;
      (bytes32 actor,, bytes32 contentHash, bytes32 secretHash) = inbox.calls(i);
      assertEq(actor, L2_PORTAL);
      assertEq(secretHash, COMMITMENT);
      assertEq(contentHash, Hash.sha256ToField(abi.encodeWithSignature("deposit(uint256)", expected)));
      assertLe(expected, OxideConstants.TX_AMOUNT_CAP);
      total += expected;
    }
    assertEq(total, _amount);
  }
}

contract OxidePortalDepositVerifiedDisabledTest is OxidePortalBase {
  function test_GivenTierDisabled_WhenDepositVerifiedIsCalled() external givenPortalIsInitialized {
    vm.expectRevert(Errors.OxidePortal__VerifiedTierDisabled.selector);
    vm.prank(USER);
    portal.depositVerified(bytes32(uint256(1)), 10 ether);
  }
}

contract OxidePortalDepositVerifiedGasTest is VerifiedTierBase {
  function _setupInbox() internal override {
    wiredInbox = IInbox(
      address(new Inbox(address(rollup), IERC20(address(0)), ROLLUP_VERSION, Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT, 1))
    );
  }

  bytes32 internal constant COMMITMENT = bytes32(uint256(0xDEADBEEF));

  function setUp() public override {
    super.setUp();
    _initialize();
    _fund(VERIFIED_USER, 4 * VERIFIED_TX_CAP);
    _issueCredential(VERIFIED_USER);
    vm.prank(VERIFIED_USER);
    portal.deposit(COMMITMENT, 100 ether);
  }

  function test_Gas_Deposit_OneMessage() external {
    emit log_named_uint("deposit, 1 message", _measure(false, 100 ether));
  }

  function test_Gas_DepositVerified_OneMessage() external {
    emit log_named_uint("depositVerified, 1 message", _measure(true, 100 ether));
  }

  function test_Gas_DepositVerified_TwoMessages() external {
    emit log_named_uint("depositVerified, 2 messages", _measure(true, 2 * OxideConstants.TX_AMOUNT_CAP));
  }

  function test_Gas_DepositVerified_TenMessages() external {
    emit log_named_uint("depositVerified, 10 messages", _measure(true, VERIFIED_TX_CAP));
  }

  function _measure(bool _verified, uint256 _amount) internal returns (uint256 used) {
    vm.prank(VERIFIED_USER);
    uint256 before = gasleft();
    if (_verified) {
      portal.depositVerified(COMMITMENT, _amount);
    } else {
      portal.deposit(COMMITMENT, _amount);
    }
    used = before - gasleft();
  }
}
