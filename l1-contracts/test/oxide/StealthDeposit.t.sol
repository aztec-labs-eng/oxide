// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {OxideTestERC20} from "@shared-l1/mocks/OxideTestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MessageHashUtils} from "@oz/utils/cryptography/MessageHashUtils.sol";

import {StealthDeposit} from "@shared-l1-deposit/StealthDeposit.sol";
import {DepositPool} from "@shared-l1-deposit/DepositPool.sol";
import {ITEEPortalDeposit} from "@shared-l1-deposit/ITEEPortalDeposit.sol";

/// @dev Stand-in for the TEE portal: escrows the forwarded amount (pulled from the pool, mirroring
///      `TEEPortal.deposit`'s `safeTransferFrom(msg.sender, ...)`) and records the last claim so the
///      test can assert the recipient hash and amount that reached the portal.
contract MockDepositPortal is ITEEPortalDeposit {
  IERC20 internal immutable TOKEN;
  uint256 public nextIndex;

  bytes32 public lastRecipientHash;
  uint256 public lastAmount;
  uint256 public escrowed;

  constructor(IERC20 _token) {
    TOKEN = _token;
  }

  function deposit(bytes32 recipientHash, uint256 amount) external override returns (bytes32 key, uint256 index) {
    TOKEN.transferFrom(msg.sender, address(this), amount);
    escrowed += amount;
    lastRecipientHash = recipientHash;
    lastAmount = amount;
    index = nextIndex++;
    key = keccak256(abi.encode(recipientHash, amount, index));
  }
}

contract StealthDepositTest is Test {
  uint32 internal constant ROLLUP_VERSION = 7;
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 1000;

  OxideTestERC20 internal token;
  DepositPool internal pool;
  MockDepositPortal internal portal;

  address internal owner = makeAddr("owner");
  address internal relayer = makeAddr("relayer");
  address internal subsidyManager = makeAddr("subsidyManager");

  function setUp() public {
    token = new OxideTestERC20("Test", "TST", address(this));
    portal = new MockDepositPortal(IERC20(address(token)));

    vm.prank(owner);
    pool = new DepositPool(ROLLUP_VERSION, owner);
    vm.prank(owner);
    pool.registerPortal(address(token), portal);
  }

  function _deploy(address recoveryAddress) internal returns (StealthDeposit) {
    return new StealthDeposit(RECIPIENT_HASH, recoveryAddress, ROLLUP_VERSION, address(pool), subsidyManager);
  }

  function test_sweepForwardsFullBalanceToPortal() public {
    StealthDeposit deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectEmit(true, true, true, true, address(deposit));
    emit StealthDeposit.Sweep(0, DEPOSIT_AMOUNT);

    deposit.sweep(address(token), relayer);

    // The whole balance reached the portal addressed by the recipient hash; nothing lingers in the
    // deposit or the pool (bare forwarder keeps no fee).
    assertEq(portal.escrowed(), DEPOSIT_AMOUNT);
    assertEq(portal.lastRecipientHash(), RECIPIENT_HASH);
    assertEq(portal.lastAmount(), DEPOSIT_AMOUNT);
    assertEq(token.balanceOf(address(deposit)), 0);
    assertEq(token.balanceOf(address(pool)), 0);
  }

  function test_sweepRevertsOnEmptyBalance() public {
    StealthDeposit deposit = _deploy(makeAddr("recovery"));
    vm.expectRevert(StealthDeposit.EmptyBalance.selector);
    deposit.sweep(address(token), relayer);
  }

  function test_sweepRevertsOnRollupVersionMismatch() public {
    vm.prank(owner);
    DepositPool otherPool = new DepositPool(ROLLUP_VERSION + 1, owner);
    vm.prank(owner);
    otherPool.registerPortal(address(token), portal);

    StealthDeposit deposit =
      new StealthDeposit(RECIPIENT_HASH, makeAddr("recovery"), ROLLUP_VERSION, address(otherPool), subsidyManager);
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectRevert(StealthDeposit.RollupVersionMismatch.selector);
    deposit.sweep(address(token), relayer);
  }

  function test_recoverERC20TransfersBalanceToTarget() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    StealthDeposit deposit = _deploy(recovery);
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
    StealthDeposit deposit = _deploy(recovery);
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(recoveryPk, address(deposit), target, address(token), nonce);
    deposit.recoverERC20(sig, target, address(token), nonce);

    // Refund the deposit so the empty-balance guard isn't what trips; the nonce guard must fire first.
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    vm.expectRevert(StealthDeposit.NonceAlreadyUsed.selector);
    deposit.recoverERC20(sig, target, address(token), nonce);
  }

  function test_recoverERC20RevertsOnWrongSigner() public {
    StealthDeposit deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    (, uint256 attackerPk) = makeAddrAndKey("attacker");
    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(attackerPk, address(deposit), target, address(token), nonce);

    vm.expectRevert(StealthDeposit.InvalidSignature.selector);
    deposit.recoverERC20(sig, target, address(token), nonce);
  }

  function test_recoverETHTransfersBalanceToTarget() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    StealthDeposit deposit = _deploy(recovery);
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
    StealthDeposit deposit = _deploy(recovery);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(recoveryPk, address(deposit), target, nonce);

    vm.expectRevert(StealthDeposit.EmptyBalance.selector);
    deposit.recoverETH(sig, target, nonce);
  }

  function test_recoverETHRevertsOnReusedNonce() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    StealthDeposit deposit = _deploy(recovery);
    vm.deal(address(deposit), DEPOSIT_AMOUNT);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(recoveryPk, address(deposit), target, nonce);
    deposit.recoverETH(sig, target, nonce);

    // Refund the deposit so the empty-balance guard isn't what trips; the nonce guard must fire first.
    vm.deal(address(deposit), DEPOSIT_AMOUNT);
    vm.expectRevert(StealthDeposit.NonceAlreadyUsed.selector);
    deposit.recoverETH(sig, target, nonce);
  }

  function test_recoverETHRevertsOnWrongSigner() public {
    StealthDeposit deposit = _deploy(makeAddr("recovery"));
    vm.deal(address(deposit), DEPOSIT_AMOUNT);

    (, uint256 attackerPk) = makeAddrAndKey("attacker");
    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signETHRecovery(attackerPk, address(deposit), target, nonce);

    vm.expectRevert(StealthDeposit.InvalidSignature.selector);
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
