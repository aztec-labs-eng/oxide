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

  function test_depositSweepIsEquivalentToPlainForward() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectEmit(true, true, true, true, address(deposit));
    emit SIPABase.Sweep(0, DEPOSIT_AMOUNT);

    _sweep(deposit);

    assertEq(portal.escrowed(), DEPOSIT_AMOUNT);
    assertEq(portal.lastRecipientCommitment(), RECIPIENT_HASH);
    assertEq(portal.lastAmount(), DEPOSIT_AMOUNT);
    assertEq(pool.lastRelayer(), relayer);
    assertEq(pool.lastToken(), address(token));
    assertEq(pool.lastFee(), fee);
    assertEq(token.balanceOf(address(deposit)), 0);
    assertEq(token.balanceOf(address(pool)), 0);
  }

  function test_sweepRevertsOnIntentDataMismatch() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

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

  function test_sweepRevertsOnRollupVersionMismatch() public {
    DepositSIPA deposit = _deployWithArgs(makeAddr("recovery"), ROLLUP_VERSION + 1, true);
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.SIPA__RollupVersionMismatch.selector);
    _sweep(deposit);
  }

  function test_plumbingIsTheImplementationsNotTheClones() public {
    DepositSIPA deposit = _deploy(makeAddr("recovery"));
    assertEq(address(deposit.depositPool()), address(pool));
    assertEq(deposit.depositFee(), fee);
    assertEq(address(implementation.DEPOSIT_POOL()), address(pool));
    assertEq(implementation.DEPOSIT_FEE(), fee);
  }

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
