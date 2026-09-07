// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MessageHashUtils} from "@oz/utils/cryptography/MessageHashUtils.sol";

import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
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

/// @dev Thin stand-in for the unified Pool's deposit side: pulls the swept balance from the SIPA and forwards it to the
///      portal, mirroring `Pool.relayedDeposit`. It records every `relayedDeposit` argument so the equivalence gate can
///      assert the deposit intent routes exactly as a plain sweep would. `rollupVersion` is fixed at construction so
///      the SIPA's version check can be exercised without standing up a real rollup.
contract MockDepositPool is IDepositPool {
  IOxidePortalDeposit internal immutable PORTAL;
  uint256 internal immutable VERSION;

  address public lastRelayer;
  address public lastToken;
  uint256 public lastFee;

  constructor(IOxidePortalDeposit _portal, uint256 _version) {
    PORTAL = _portal;
    VERSION = _version;
  }

  function rollupVersion() external view override returns (uint256) {
    return VERSION;
  }

  function relayedDeposit(address token, address relayer, uint256 amount, bytes32 recipientCommitment, uint256 fee)
    external
    override
    returns (bytes32 key, uint256 index, uint256 forwardedAmount)
  {
    lastRelayer = relayer;
    lastToken = token;
    lastFee = fee;
    IERC20(token).transferFrom(msg.sender, address(this), amount);
    IERC20(token).approve(address(PORTAL), amount);
    (key, index, forwardedAmount) = PORTAL.deposit(recipientCommitment, amount);
  }
}

/// @dev An intent that routes whatever fee the test asks for. `DepositSIPA` always routes zero and
///      `RegistrationController` refuses a short fee before the base ever sees one, so this is what reaches
///      `SIPABase`'s own guard against a fee that cannot cover the relayer's cut.
contract FeeRoutingSIPA is SIPABase {
  constructor(IDepositPool pool, uint256 fee) SIPABase(pool, fee) {}

  function INTENT() external pure override returns (Intent) {
    return Intent.Deposit;
  }

  function _execute(address, bytes calldata intentData, bytes calldata)
    internal
    pure
    override
    returns (Routing memory)
  {
    (bytes32 recipientCommitment, address feeRecipient, uint256 fee) =
      abi.decode(intentData, (bytes32, address, uint256));
    return Routing({feeRecipient: feeRecipient, fee: fee, remainderRecipient: recipientCommitment});
  }
}

/// @notice The deposit intent (`DepositSIPA`) and the shared `SIPABase` custody/recovery. The equivalence gate proves a
///         deposit sweep is behaviorally the old plain sweep: the whole balance bridges to the recipient with zero fee,
///         same routing, same event, same balances.
contract DepositSIPATest is Test {
  uint256 internal constant ROLLUP_VERSION = 7;
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 1000;

  TestERC20 internal token;
  MockDepositPool internal pool;
  MockDepositPortal internal portal;
  DepositSIPA internal implementation;
  uint256 internal fee = DEPOSIT_FEE;

  address internal relayer = makeAddr("relayer");
  address internal subsidyManager = makeAddr("subsidyManager");

  function setUp() public {
    token = new TestERC20("Test", "TST", address(this));
    portal = new MockDepositPortal(IERC20(address(token)));
    pool = new MockDepositPool(portal, ROLLUP_VERSION);
    implementation = new DepositSIPA(IDepositPool(address(pool)), fee);
  }

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _intentData(bytes32 recipientCommitment) internal pure returns (bytes memory) {
    return abi.encode(recipientCommitment);
  }

  function _deploy(address recoveryAddress) internal returns (DepositSIPA) {
    return _deployWithArgs(recoveryAddress, ROLLUP_VERSION, true);
  }

  function _deployWithArgs(address recoveryAddress, uint256 rollupVersion, bool resweepable)
    internal
    returns (DepositSIPA)
  {
    bytes memory args = abi.encode(
      SIPABase.Args({
        intentHash: keccak256(_intentData(RECIPIENT_HASH)),
        recoveryAddress: recoveryAddress,
        rollupVersion: rollupVersion,
        resweepable: resweepable
      })
    );
    return DepositSIPA(Clones.cloneWithImmutableArgs(address(implementation), args));
  }

  function _sweep(DepositSIPA deposit) internal {
    deposit.sweep(address(token), relayer, _intentData(RECIPIENT_HASH), "");
  }

  // ── equivalence gate: a deposit intent sweeps identically to the plain forward ──

  function test_depositSweepIsEquivalentToPlainForward() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectEmit(true, true, true, true, address(deposit));
    emit SIPABase.Sweep(0, DEPOSIT_AMOUNT);

    _sweep(deposit);

    // Same recipient routing: the whole balance reached the portal addressed by the recipient commitment, zero fee.
    assertEq(portal.escrowed(), DEPOSIT_AMOUNT);
    assertEq(portal.lastRecipientCommitment(), RECIPIENT_HASH);
    assertEq(portal.lastAmount(), DEPOSIT_AMOUNT);
    // Same passthrough of relayer and token as a plain sweep, and the fee is the implementation's own.
    assertEq(pool.lastRelayer(), relayer);
    assertEq(pool.lastToken(), address(token));
    assertEq(pool.lastFee(), fee);
    // Same balances: nothing lingers in the SIPA or the pool (bare forwarder keeps no fee).
    assertEq(token.balanceOf(address(deposit)), 0);
    assertEq(token.balanceOf(address(pool)), 0);
  }

  function test_sweepRevertsOnIntentDataMismatch() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    // intentData that does not hash to the committed intentHash is rejected before any funds move.
    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    deposit.sweep(address(token), relayer, _intentData(keccak256("other")), "");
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
    DepositSIPA deposit = _deployWithArgs(makeAddr("recovery"), ROLLUP_VERSION, false);
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    _sweep(deposit);
    assertTrue(deposit.swept());

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    vm.expectRevert(Errors.SIPA__AlreadySwept.selector);
    _sweep(deposit);
  }

  // The sweep gate does not block recovery: funds stranded after a non-resweepable sweep stay recoverable.
  function test_nonResweepableRecoverAfterSweep() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    DepositSIPA deposit = _deployWithArgs(recovery, ROLLUP_VERSION, false);
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    _sweep(deposit);

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce-1");
    bytes memory sig = _signERC20Recovery(recoveryPk, address(deposit), target, address(token), nonce);
    deposit.recoverERC20(sig, target, address(token), nonce);

    assertEq(token.balanceOf(target), DEPOSIT_AMOUNT);
  }

  /// @dev The clone still names the rollup version it was funded for, and the implementation's own pool has to be
  ///      serving that version.
  function test_sweepRevertsOnRollupVersionMismatch() public {
    DepositSIPA deposit = _deployWithArgs(makeAddr("recovery"), ROLLUP_VERSION + 1, true);
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.SIPA__RollupVersionMismatch.selector);
    _sweep(deposit);
  }

  /// @dev The pool and the fee store are the implementation's immutables, not fields of the clone, so a SIPA's
  ///      deployer names neither and nobody can move them afterwards.
  function test_plumbingIsTheImplementationsNotTheClones() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    assertEq(address(deposit.depositPool()), address(pool));
    assertEq(deposit.depositFee(), fee);
    assertEq(address(implementation.DEPOSIT_POOL()), address(pool));
    assertEq(implementation.DEPOSIT_FEE(), fee);
  }

  /// @dev The relayer's cut comes out of the routed fee, so a fee that cannot cover it would underflow. The base
  ///      refuses rather than trusting the figure an intent hands back.
  function test_sweepRevertsWhenTheRoutedFeeCannotCoverTheRelayerCut() public {
    uint256 relayerCut = 100;
    FeeRoutingSIPA feeImplementation = new FeeRoutingSIPA(IDepositPool(address(pool)), relayerCut);
    bytes memory intentData = abi.encode(RECIPIENT_HASH, makeAddr("funder"), relayerCut - 1);
    SIPABase sipa = SIPABase(
      Clones.cloneWithImmutableArgs(
        address(feeImplementation),
        abi.encode(
          SIPABase.Args({
            intentHash: keccak256(intentData),
            recoveryAddress: makeAddr("recovery"),
            rollupVersion: ROLLUP_VERSION,
            resweepable: true
          })
        )
      )
    );
    token.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPA__FeeBelowDepositFee.selector, relayerCut - 1, relayerCut));
    sipa.sweep(address(token), relayer, intentData, "");
  }

  function test_implementationRejectsZeroPlumbing() public {
    vm.expectRevert(Errors.SIPA__ZeroDepositPool.selector);
    new DepositSIPA(IDepositPool(address(0)), fee);

    vm.expectRevert(Errors.SIPA__ZeroDepositFee.selector);
    new DepositSIPA(IDepositPool(address(pool)), 0);
  }

  // The bare implementation has no immutable args and must stay inert.
  function test_implementationRevertsAsNotClone() public {
    vm.expectRevert(Errors.SIPA__NotClone.selector);
    implementation.sweep(address(token), relayer, _intentData(RECIPIENT_HASH), "");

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
