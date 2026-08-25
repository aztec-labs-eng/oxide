// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test, Vm} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MessageHashUtils} from "@oz/utils/cryptography/MessageHashUtils.sol";

import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev Stand-in for the Oxide portal: escrows the forwarded amount (pulled from the pool, mirroring
///      `OxidePortal.deposit`'s `safeTransferFrom(msg.sender, ...)`) and records the last claim so the
///      test can assert the recipient commitment and amount that reached the portal.
contract MockDepositPortal is IOxidePortalDeposit {
  IERC20 internal immutable TOKEN;
  uint256 public nextIndex;

  bytes32 public lastRecipientCommitment;
  uint256 public lastAmount;
  uint256 public escrowed;
  uint256 public fpcFundingCut;

  constructor(IERC20 _token) {
    TOKEN = _token;
  }

  function setFpcFundingCut(uint256 _cut) external {
    fpcFundingCut = _cut;
  }

  function deposit(bytes32 recipientCommitment, uint256 amount)
    external
    override
    returns (bytes32 key, uint256 index, uint256 creditedAmount)
  {
    TOKEN.transferFrom(msg.sender, address(this), amount);
    escrowed += amount;
    lastRecipientCommitment = recipientCommitment;
    lastAmount = amount;
    index = nextIndex++;
    key = keccak256(abi.encode(recipientCommitment, amount, index));
    creditedAmount = amount - fpcFundingCut;
  }
}

/// @dev Thin stand-in for the unified Pool's deposit side: pulls the swept balance from the SIPA and
///      forwards it to the portal, mirroring `Pool.relayedDeposit`. `rollupVersion` is fixed at
///      construction so the SIPA's version check can be exercised without standing up a real rollup.
contract MockDepositPool is IDepositPool {
  IOxidePortalDeposit internal immutable PORTAL;
  uint256 internal immutable VERSION;

  address public lastToken;
  address public lastRelayer;
  address public lastSubsidyManager;
  address public lastFeeStore;
  uint256 public lastAmount;

  constructor(IOxidePortalDeposit _portal, uint256 _version) {
    PORTAL = _portal;
    VERSION = _version;
  }

  function rollupVersion() external view override returns (uint256) {
    return VERSION;
  }

  function relayedDeposit(
    address token,
    address relayer,
    uint256 amount,
    bytes32 recipientCommitment,
    address subsidyManager,
    address feeStore
  ) external override returns (bytes32 key, uint256 index, uint256 forwardedAmount) {
    lastToken = token;
    lastRelayer = relayer;
    lastSubsidyManager = subsidyManager;
    lastFeeStore = feeStore;
    lastAmount = amount;

    IERC20(token).transferFrom(msg.sender, address(this), amount);
    IERC20(token).approve(address(PORTAL), amount);
    (key, index, forwardedAmount) = PORTAL.deposit(recipientCommitment, amount);
  }
}

contract RejectsEth {
  receive() external payable {
    revert("no thanks");
  }
}

contract DepositSIPATest is Test {
  uint256 internal constant ROLLUP_VERSION = 7;
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 1000;

  TestERC20 internal token;
  MockDepositPool internal pool;
  MockDepositPortal internal portal;
  DepositSIPA internal implementation;

  address internal relayer = makeAddr("relayer");
  address internal subsidyManager = makeAddr("subsidyManager");
  address internal feeStore = makeAddr("feeStore");

  function setUp() public {
    token = new TestERC20("Test", "TST", address(this));
    portal = new MockDepositPortal(IERC20(address(token)));
    pool = new MockDepositPool(portal, ROLLUP_VERSION);
    implementation = new DepositSIPA();
  }

  function _intentData(bytes32 recipientCommitment) internal pure returns (bytes memory) {
    return abi.encode(recipientCommitment);
  }

  function _deploy(address recoveryAddress) internal returns (DepositSIPA) {
    return _deployWithPool(recoveryAddress, pool);
  }

  function _deployWithPool(address recoveryAddress, MockDepositPool pool_) internal returns (DepositSIPA) {
    return _deployWithArgs(recoveryAddress, pool_, true);
  }

  function _deployWithArgs(address recoveryAddress, MockDepositPool pool_, bool resweepable)
    internal
    returns (DepositSIPA)
  {
    return _deployCommittedTo(_intentData(RECIPIENT_HASH), recoveryAddress, pool_, resweepable);
  }

  function _deployCommittedTo(
    bytes memory intentData_,
    address recoveryAddress,
    MockDepositPool pool_,
    bool resweepable
  ) internal returns (DepositSIPA) {
    bytes memory args = abi.encode(
      SIPABase.Args({
        intentHash: keccak256(intentData_),
        recoveryAddress: recoveryAddress,
        rollupVersion: ROLLUP_VERSION,
        depositPool: IDepositPool(address(pool_)),
        depositFeeStore: feeStore,
        resweepable: resweepable
      })
    );
    return DepositSIPA(Clones.cloneWithImmutableArgs(address(implementation), args));
  }

  function _sweep(DepositSIPA deposit) internal {
    deposit.sweep(address(token), relayer, subsidyManager, _intentData(RECIPIENT_HASH), "");
  }

  function _advancePortalIndexWithAnUnrelatedSweep() internal {
    DepositSIPA other = _deploy(makeAddr("recovery"));
    token.mint(address(other), DEPOSIT_AMOUNT);
    _sweep(other);
  }

  function test_depositSweepIsEquivalentToPlainForward() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectEmit(true, true, true, true, address(deposit));
    emit SIPABase.Sweep(0, DEPOSIT_AMOUNT);

    _sweep(deposit);

    // The whole balance reached the portal addressed by the recipient commitment; nothing lingers in the
    // deposit or the pool (bare forwarder keeps no fee).
    assertEq(portal.escrowed(), DEPOSIT_AMOUNT);
    assertEq(portal.lastRecipientCommitment(), RECIPIENT_HASH);
    assertEq(portal.lastAmount(), DEPOSIT_AMOUNT);
    assertEq(token.balanceOf(address(deposit)), 0);
    assertEq(token.balanceOf(address(pool)), 0);

    assertEq(pool.lastToken(), address(token));
    assertEq(pool.lastRelayer(), relayer);
    assertEq(pool.lastSubsidyManager(), subsidyManager);
    assertEq(pool.lastFeeStore(), feeStore);
    assertEq(pool.lastAmount(), DEPOSIT_AMOUNT);

    assertEq(token.allowance(address(deposit), address(pool)), 0, "the sweep's approval to the pool is spent exactly");
  }

  function testFuzz_sweepForwardsWhateverBalanceIsThere(uint256 amount) public {
    amount = bound(amount, 1, type(uint128).max);
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), amount);

    _sweep(deposit);

    assertEq(pool.lastAmount(), amount);
    assertEq(portal.escrowed(), amount);
    assertEq(token.balanceOf(address(deposit)), 0);
  }

  function test_sweepEmitsOnlySweepWithPortalReportedValues() public {
    uint256 cut = 7;
    portal.setFpcFundingCut(cut);
    _advancePortalIndexWithAnUnrelatedSweep();

    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.recordLogs();
    _sweep(deposit);
    Vm.Log[] memory logs = vm.getRecordedLogs();

    uint256 emitted;
    for (uint256 i = 0; i < logs.length; i++) {
      if (logs[i].emitter != address(deposit)) continue;
      emitted++;

      assertEq(logs[i].topics.length, 1, "Sweep carries no indexed argument");
      assertEq(logs[i].topics[0], SIPABase.Sweep.selector);
      (uint256 index, uint256 amount) = abi.decode(logs[i].data, (uint256, uint256));
      assertEq(index, 1, "index is the portal's inbox leaf, not a per-SIPA counter");
      assertEq(amount, DEPOSIT_AMOUNT - cut, "amount is what the portal credits, not the balance swept");
    }
    assertEq(emitted, 1, "a sweep emits Sweep from the SIPA and nothing else");
  }

  function test_sweepIsPermissionlessAndCreditsTheArgumentRelayer() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.prank(makeAddr("stranger"));
    deposit.sweep(address(token), relayer, subsidyManager, _intentData(RECIPIENT_HASH), "");

    assertEq(pool.lastRelayer(), relayer);
    assertEq(portal.escrowed(), DEPOSIT_AMOUNT);
  }

  function test_sweepRevertsOnIntentDataMismatch() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    deposit.sweep(address(token), relayer, subsidyManager, _intentData(keccak256("other")), "");
  }

  function test_intentDataMismatchOutranksEmptyBalance() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    deposit.sweep(address(token), relayer, subsidyManager, _intentData(keccak256("other")), "");
  }

  function test_sweepRejectsOverlongIntentDataThatDecodeWouldTruncate() public {
    bytes memory longData = abi.encode(RECIPIENT_HASH, keccak256("trailing-word"));
    DepositSIPA deposit = _deployCommittedTo(longData, makeAddr("recovery"), pool, true);
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.DepositSIPA__InvalidIntentDataLength.selector);
    deposit.sweep(address(token), relayer, subsidyManager, longData, "");
  }

  function test_sweepIgnoresProofs() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    deposit.sweep(address(token), relayer, subsidyManager, _intentData(RECIPIENT_HASH), hex"deadbeef");

    assertEq(portal.escrowed(), DEPOSIT_AMOUNT);
    assertEq(portal.lastRecipientCommitment(), RECIPIENT_HASH);
    assertEq(token.balanceOf(address(deposit)), 0);
  }

  function test_sweepRevertsOnEmptyBalance() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    vm.expectRevert(Errors.SIPA__EmptyBalance.selector);
    _sweep(deposit);
  }

  function test_resweepableSweepsTwice() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    _sweep(deposit);

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    _sweep(deposit);

    assertEq(portal.escrowed(), 2 * DEPOSIT_AMOUNT);
    assertFalse(deposit.swept());
  }

  function test_nonResweepableSecondSweepReverts() public {
    DepositSIPA deposit = _deployWithArgs(makeAddr("recovery"), pool, false);
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    _sweep(deposit);
    assertTrue(deposit.swept());

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    vm.expectRevert(Errors.SIPA__AlreadySwept.selector);
    _sweep(deposit);
  }

  function test_revertedSweepLeavesNonResweepableSweepable() public {
    DepositSIPA deposit = _deployWithArgs(makeAddr("recovery"), pool, false);

    vm.expectRevert(Errors.SIPA__EmptyBalance.selector);
    _sweep(deposit);
    assertFalse(deposit.swept());

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    _sweep(deposit);

    assertTrue(deposit.swept());
    assertEq(portal.escrowed(), DEPOSIT_AMOUNT);
  }

  // The sweep gate does not block recovery: funds stranded after a non-resweepable sweep stay recoverable.
  function test_nonResweepableRecoverAfterSweep() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA deposit = _deployWithArgs(recovery, pool, false);
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    _sweep(deposit);

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(recoveryPk, address(deposit), target, address(token), nonce);
    deposit.recoverERC20(sig, target, address(token), nonce);

    assertEq(token.balanceOf(target), DEPOSIT_AMOUNT);
  }

  function test_sweepRevertsOnRollupVersionMismatch() public {
    MockDepositPool otherPool = new MockDepositPool(portal, ROLLUP_VERSION + 1);

    DepositSIPA deposit = _deployWithPool(makeAddr("recovery"), otherPool);
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.SIPA__RollupVersionMismatch.selector);
    _sweep(deposit);
  }

  function test_rollupVersionMismatchOutranksEmptyBalance() public {
    MockDepositPool otherPool = new MockDepositPool(portal, ROLLUP_VERSION + 1);
    DepositSIPA deposit = _deployWithPool(makeAddr("recovery"), otherPool);

    vm.expectRevert(Errors.SIPA__RollupVersionMismatch.selector);
    _sweep(deposit);
  }

  function test_accessorsReturnTheClonesCommittedArgs() public {
    address recovery = makeAddr("recovery");
    DepositSIPA deposit = _deployWithArgs(recovery, pool, false);

    assertEq(deposit.intentHash(), keccak256(_intentData(RECIPIENT_HASH)));
    assertEq(deposit.recoveryAddress(), recovery);
    assertEq(deposit.rollupVersion(), ROLLUP_VERSION);
    assertEq(address(deposit.depositPool()), address(pool));
    assertEq(deposit.depositFeeStore(), feeStore);
    assertFalse(deposit.resweepable());
    assertTrue(_deployWithArgs(recovery, pool, true).resweepable());
  }

  // The bare implementation has no immutable args and must stay inert.
  function test_implementationRevertsAsNotClone() public {
    vm.expectRevert(Errors.SIPA__NotClone.selector);
    implementation.sweep(address(token), relayer, subsidyManager, _intentData(RECIPIENT_HASH), "");

    vm.expectRevert(Errors.SIPA__NotClone.selector);
    implementation.intentHash();
  }

  function test_recoverERC20TransfersBalanceToTarget() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA deposit = _deploy(recovery);
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(recoveryPk, address(deposit), target, address(token), nonce);

    deposit.recoverERC20(sig, target, address(token), nonce);

    assertEq(token.balanceOf(target), DEPOSIT_AMOUNT);
    assertEq(token.balanceOf(address(deposit)), 0);
    assertTrue(deposit.usedNonces(nonce));
  }

  function test_recoverERC20RevertsOnReusedNonce() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA deposit = _deploy(recovery);
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(recoveryPk, address(deposit), target, address(token), nonce);
    deposit.recoverERC20(sig, target, address(token), nonce);

    // Refund the deposit so the empty-balance guard isn't what trips; the nonce guard must fire first.
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    vm.expectRevert(Errors.SIPA__NonceAlreadyUsed.selector);
    deposit.recoverERC20(sig, target, address(token), nonce);
  }

  function test_recoverERC20AcceptsAFreshNonceAfterASpentOne() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA deposit = _deploy(recovery);
    address target = makeAddr("target");

    bytes32 first = keccak256("nonce-1");
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    deposit.recoverERC20(
      _signERC20Recovery(recoveryPk, address(deposit), target, address(token), first), target, address(token), first
    );

    bytes32 second = keccak256("nonce-2");
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    deposit.recoverERC20(
      _signERC20Recovery(recoveryPk, address(deposit), target, address(token), second), target, address(token), second
    );

    assertEq(token.balanceOf(target), 2 * DEPOSIT_AMOUNT);
    assertTrue(deposit.usedNonces(first));
    assertTrue(deposit.usedNonces(second));
  }

  function test_recoverERC20RevertsOnWrongSigner() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    (, uint256 attackerPk) = makeAddrAndKey("attacker");
    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(attackerPk, address(deposit), target, address(token), nonce);

    vm.expectRevert(Errors.SIPA__InvalidSignature.selector);
    deposit.recoverERC20(sig, target, address(token), nonce);
  }

  function test_recoverERC20SignatureIsBoundToOneClone() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA signedFor = _deploy(recovery);
    DepositSIPA sibling = _deploy(recovery);
    token.mint(address(sibling), DEPOSIT_AMOUNT);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(recoveryPk, address(signedFor), target, address(token), nonce);

    vm.expectRevert(Errors.SIPA__InvalidSignature.selector);
    sibling.recoverERC20(sig, target, address(token), nonce);
  }

  function test_recoverETHTransfersBalanceToTarget() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA deposit = _deploy(recovery);
    vm.deal(address(deposit), DEPOSIT_AMOUNT);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(recoveryPk, address(deposit), target, nonce);

    deposit.recoverETH(sig, target, nonce);

    assertEq(target.balance, DEPOSIT_AMOUNT);
    assertEq(address(deposit).balance, 0);
    assertTrue(deposit.usedNonces(nonce));
  }

  function test_recoverETHRevertsOnEmptyBalance() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA deposit = _deploy(recovery);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(recoveryPk, address(deposit), target, nonce);

    vm.expectRevert(Errors.SIPA__EmptyBalance.selector);
    deposit.recoverETH(sig, target, nonce);
  }

  function test_recoverETHRevertsOnReusedNonce() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA deposit = _deploy(recovery);
    vm.deal(address(deposit), DEPOSIT_AMOUNT);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(recoveryPk, address(deposit), target, nonce);
    deposit.recoverETH(sig, target, nonce);

    // Refund the deposit so the empty-balance guard isn't what trips; the nonce guard must fire first.
    vm.deal(address(deposit), DEPOSIT_AMOUNT);
    vm.expectRevert(Errors.SIPA__NonceAlreadyUsed.selector);
    deposit.recoverETH(sig, target, nonce);
  }

  function test_recoverETHRevertsOnWrongSigner() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    vm.deal(address(deposit), DEPOSIT_AMOUNT);

    (, uint256 attackerPk) = makeAddrAndKey("attacker");
    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(attackerPk, address(deposit), target, nonce);

    vm.expectRevert(Errors.SIPA__InvalidSignature.selector);
    deposit.recoverETH(sig, target, nonce);
  }

  function test_recoverETHRevertsWhenTargetRejectsEth() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA deposit = _deploy(recovery);
    vm.deal(address(deposit), DEPOSIT_AMOUNT);

    address target = address(new RejectsEth());
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(recoveryPk, address(deposit), target, nonce);

    vm.expectRevert(Errors.SIPA__EthTransferFailed.selector);
    deposit.recoverETH(sig, target, nonce);

    assertEq(address(deposit).balance, DEPOSIT_AMOUNT);
    assertFalse(deposit.usedNonces(nonce), "a failed transfer leaves the nonce unspent for a retry elsewhere");
  }

  function _signERC20Recovery(uint256 pk, address deposit, address target, address tkn, bytes32 nonce)
    internal
    view
    returns (bytes memory)
  {
    bytes32 digest =
      MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode(deposit, block.chainid, target, tkn, nonce)));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
    return abi.encodePacked(r, s, v);
  }

  function _signETHRecovery(uint256 pk, address deposit, address target, bytes32 nonce)
    internal
    view
    returns (bytes memory)
  {
    bytes32 digest =
      MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode(deposit, block.chainid, target, nonce)));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
    return abi.encodePacked(r, s, v);
  }
}
