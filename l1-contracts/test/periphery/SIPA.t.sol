// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MessageHashUtils} from "@oz/utils/cryptography/MessageHashUtils.sol";

import {SIPA} from "@periphery/SIPA.sol";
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

  constructor(IERC20 _token) {
    TOKEN = _token;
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
    creditedAmount = amount;
  }
}

/// @dev Thin stand-in for the unified Pool's deposit side: pulls the swept balance from the SIPA and
///      forwards it to the portal, mirroring `Pool.relayedDeposit`. `rollupVersion` is fixed at
///      construction so the SIPA's version check can be exercised without standing up a real rollup.
contract MockDepositPool is IDepositPool {
  IOxidePortalDeposit internal immutable PORTAL;
  uint256 internal immutable VERSION;

  constructor(IOxidePortalDeposit _portal, uint256 _version) {
    PORTAL = _portal;
    VERSION = _version;
  }

  function rollupVersion() external view override returns (uint256) {
    return VERSION;
  }

  function relayedDeposit(
    address token,
    address,
    /* relayer */
    uint256 amount,
    bytes32 recipientCommitment,
    address,
    address
  )
    external
    override
    returns (bytes32 key, uint256 index, uint256 forwardedAmount)
  {
    IERC20(token).transferFrom(msg.sender, address(this), amount);
    IERC20(token).approve(address(PORTAL), amount);
    (key, index, forwardedAmount) = PORTAL.deposit(recipientCommitment, amount);
  }
}

contract SIPATest is Test {
  uint256 internal constant ROLLUP_VERSION = 7;
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 1000;

  TestERC20 internal token;
  MockDepositPool internal pool;
  MockDepositPortal internal portal;
  SIPA internal implementation;

  address internal relayer = makeAddr("relayer");
  address internal subsidyManager = makeAddr("subsidyManager");

  function setUp() public {
    token = new TestERC20("Test", "TST", address(this));
    portal = new MockDepositPortal(IERC20(address(token)));
    pool = new MockDepositPool(portal, ROLLUP_VERSION);
    implementation = new SIPA();
  }

  function _deploy(address recoveryAddress) internal returns (SIPA) {
    return _deployWithPool(recoveryAddress, pool);
  }

  function _deployWithPool(address recoveryAddress, MockDepositPool pool_) internal returns (SIPA) {
    return _deployWithArgs(recoveryAddress, pool_, true);
  }

  function _deployWithArgs(address recoveryAddress, MockDepositPool pool_, bool resweepable) internal returns (SIPA) {
    bytes memory args = abi.encode(
      RECIPIENT_HASH, recoveryAddress, ROLLUP_VERSION, address(pool_), makeAddr("feeStore"), resweepable, bytes32(0)
    );
    return SIPA(Clones.cloneWithImmutableArgs(address(implementation), args));
  }

  function test_sweepForwardsFullBalanceToPortal() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectEmit(true, true, true, true, address(deposit));
    emit SIPA.Sweep(0, DEPOSIT_AMOUNT);

    deposit.sweep(address(token), relayer, subsidyManager);

    // The whole balance reached the portal addressed by the recipient commitment; nothing lingers in the
    // deposit or the pool (bare forwarder keeps no fee).
    assertEq(portal.escrowed(), DEPOSIT_AMOUNT);
    assertEq(portal.lastRecipientCommitment(), RECIPIENT_HASH);
    assertEq(portal.lastAmount(), DEPOSIT_AMOUNT);
    assertEq(token.balanceOf(address(deposit)), 0);
    assertEq(token.balanceOf(address(pool)), 0);
  }

  function test_sweepRevertsOnEmptyBalance() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    vm.expectRevert(Errors.SIPA__EmptyBalance.selector);
    deposit.sweep(address(token), relayer, subsidyManager);
  }

  function test_resweepableSweepsTwice() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    deposit.sweep(address(token), relayer, subsidyManager);

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    deposit.sweep(address(token), relayer, subsidyManager);

    assertEq(portal.escrowed(), 2 * DEPOSIT_AMOUNT);
    assertFalse(deposit.swept());
  }

  function test_nonResweepableSecondSweepReverts() public {
    SIPA deposit = _deployWithArgs(makeAddr("recovery"), pool, false);
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    deposit.sweep(address(token), relayer, subsidyManager);
    assertTrue(deposit.swept());

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    vm.expectRevert(Errors.SIPA__AlreadySwept.selector);
    deposit.sweep(address(token), relayer, subsidyManager);
  }

  // The sweep gate does not block recovery: funds stranded after a non-resweepable sweep stay recoverable.
  function test_nonResweepableRecoverAfterSweep() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    SIPA deposit = _deployWithArgs(recovery, pool, false);
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    deposit.sweep(address(token), relayer, subsidyManager);

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(recoveryPk, address(deposit), target, address(token), nonce);
    deposit.recoverERC20(sig, target, address(token), nonce);

    assertEq(token.balanceOf(target), DEPOSIT_AMOUNT);
  }

  function test_sweepRevertsOnRollupVersionMismatch() public {
    MockDepositPool otherPool = new MockDepositPool(portal, ROLLUP_VERSION + 1);

    SIPA deposit = _deployWithPool(makeAddr("recovery"), otherPool);
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.SIPA__RollupVersionMismatch.selector);
    deposit.sweep(address(token), relayer, subsidyManager);
  }

  // The bare implementation has no immutable args and must stay inert.
  function test_implementationRevertsAsNotClone() public {
    vm.expectRevert(Errors.SIPA__NotClone.selector);
    implementation.sweep(address(token), relayer, subsidyManager);

    vm.expectRevert(Errors.SIPA__NotClone.selector);
    implementation.recipientCommitment();
  }

  function test_recoverERC20TransfersBalanceToTarget() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    SIPA deposit = _deploy(recovery);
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
    SIPA deposit = _deploy(recovery);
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

  function test_recoverERC20RevertsOnWrongSigner() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    (, uint256 attackerPk) = makeAddrAndKey("attacker");
    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(attackerPk, address(deposit), target, address(token), nonce);

    vm.expectRevert(Errors.SIPA__InvalidSignature.selector);
    deposit.recoverERC20(sig, target, address(token), nonce);
  }

  function test_recoverETHTransfersBalanceToTarget() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    SIPA deposit = _deploy(recovery);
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
    SIPA deposit = _deploy(recovery);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(recoveryPk, address(deposit), target, nonce);

    vm.expectRevert(Errors.SIPA__EmptyBalance.selector);
    deposit.recoverETH(sig, target, nonce);
  }

  function test_recoverETHRevertsOnReusedNonce() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    SIPA deposit = _deploy(recovery);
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
    SIPA deposit = _deploy(makeAddr("recovery"));
    vm.deal(address(deposit), DEPOSIT_AMOUNT);

    (, uint256 attackerPk) = makeAddrAndKey("attacker");
    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(attackerPk, address(deposit), target, nonce);

    vm.expectRevert(Errors.SIPA__InvalidSignature.selector);
    deposit.recoverETH(sig, target, nonce);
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
