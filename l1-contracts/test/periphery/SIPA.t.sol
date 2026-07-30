// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MessageHashUtils} from "@oz/utils/cryptography/MessageHashUtils.sol";

import {SIPA} from "@periphery/SIPA.sol";
import {FundingProof} from "@periphery/FundingProofLib.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {Errors} from "@periphery/Errors.sol";
import {FundingProofFixture} from "@test/fixtures/FundingProofFixture.sol";
import {MockSanctionsList} from "@test/fixtures/MockSanctionsList.sol";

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

  function deposit(bytes32 recipientCommitment, uint256 amount) external override returns (bytes32 key, uint256 index) {
    TOKEN.transferFrom(msg.sender, address(this), amount);
    escrowed += amount;
    lastRecipientCommitment = recipientCommitment;
    lastAmount = amount;
    index = nextIndex++;
    key = keccak256(abi.encode(recipientCommitment, amount, index));
  }
}

/// @dev Thin stand-in for the unified Pool's deposit side: pulls the swept amount from the SIPA and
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
    (key, index) = PORTAL.deposit(recipientCommitment, amount);
    forwardedAmount = amount;
  }
}

contract SIPATest is Test {
  uint256 internal constant ROLLUP_VERSION = 7;
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 1000;

  TestERC20 internal token;
  MockDepositPool internal pool;
  MockDepositPortal internal portal;
  MockSanctionsList internal sanctions;
  SIPA internal implementation;

  address internal relayer = makeAddr("relayer");
  address internal subsidyManager = makeAddr("subsidyManager");
  address internal funder = makeAddr("funder");

  /// @dev Each synthetic funding proof claims its own past block; counts down from just below `block.number` so
  ///      every proof stays inside the BLOCKHASH window.
  uint256 internal nextProofBlock;

  function setUp() public {
    vm.roll(1000);
    nextProofBlock = block.number - 1;

    token = new TestERC20("Test", "TST", address(this));
    portal = new MockDepositPortal(IERC20(address(token)));
    pool = new MockDepositPool(portal, ROLLUP_VERSION);
    sanctions = new MockSanctionsList();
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
      RECIPIENT_HASH,
      recoveryAddress,
      ROLLUP_VERSION,
      address(pool_),
      makeAddr("feeStore"),
      address(sanctions),
      resweepable
    );
    return SIPA(Clones.cloneWithImmutableArgs(address(implementation), args));
  }

  /// @dev Mints `amount` to the SIPA and registers a matching synthetic funding proof from `funder`.
  function _fund(SIPA deposit, uint256 amount) internal returns (FundingProof memory) {
    token.mint(address(deposit), amount);
    return _proveFunding(deposit, amount);
  }

  function _proveFunding(SIPA deposit, uint256 amount) internal returns (FundingProof memory) {
    return FundingProofFixture.register(nextProofBlock--, address(token), funder, address(deposit), amount);
  }

  function _emptyProof() internal pure returns (FundingProof memory proof) {
    proof.receiptProof = new bytes[](0);
  }

  // ---------------------------------------------------------------------------
  // Sweep
  // ---------------------------------------------------------------------------

  function test_sweepForwardsProvenAmountToPortal() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    FundingProof memory proof = _fund(deposit, DEPOSIT_AMOUNT);

    vm.expectEmit(true, true, true, true, address(deposit));
    emit SIPA.Sweep(0, DEPOSIT_AMOUNT);

    deposit.sweep(address(token), relayer, subsidyManager, proof);

    // The proven amount reached the portal addressed by the recipient commitment; nothing lingers in the
    // deposit or the pool (bare forwarder keeps no fee).
    assertEq(portal.escrowed(), DEPOSIT_AMOUNT);
    assertEq(portal.lastRecipientCommitment(), RECIPIENT_HASH);
    assertEq(portal.lastAmount(), DEPOSIT_AMOUNT);
    assertEq(token.balanceOf(address(deposit)), 0);
    assertEq(token.balanceOf(address(pool)), 0);
  }

  // Only the proven funding is relayed: unattributed dust on top of it stays behind instead of blocking the sweep.
  function test_sweepLeavesUnprovenRemainder() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    FundingProof memory proof = _fund(deposit, DEPOSIT_AMOUNT);
    token.mint(address(deposit), 3); // dust from an unproven source

    deposit.sweep(address(token), relayer, subsidyManager, proof);

    assertEq(portal.lastAmount(), DEPOSIT_AMOUNT);
    assertEq(token.balanceOf(address(deposit)), 3);
  }

  function test_sweepRevertsOnInsufficientBalance() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    FundingProof memory proof = _proveFunding(deposit, DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPA__InsufficientBalance.selector, 0, DEPOSIT_AMOUNT));
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  function test_sweepRevertsOnZeroAmountFunding() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    FundingProof memory proof = _proveFunding(deposit, 0);

    vm.expectRevert(Errors.SIPA__EmptyBalance.selector);
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  function test_resweepableSweepsTwice() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    deposit.sweep(address(token), relayer, subsidyManager, _fund(deposit, DEPOSIT_AMOUNT));
    deposit.sweep(address(token), relayer, subsidyManager, _fund(deposit, DEPOSIT_AMOUNT));

    assertEq(portal.escrowed(), 2 * DEPOSIT_AMOUNT);
    assertFalse(deposit.swept());
  }

  function test_nonResweepableSecondSweepReverts() public {
    SIPA deposit = _deployWithArgs(makeAddr("recovery"), pool, false);
    deposit.sweep(address(token), relayer, subsidyManager, _fund(deposit, DEPOSIT_AMOUNT));
    assertTrue(deposit.swept());

    FundingProof memory proof = _fund(deposit, DEPOSIT_AMOUNT);
    vm.expectRevert(Errors.SIPA__AlreadySwept.selector);
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  // The sweep gate does not block recovery: funds stranded after a non-resweepable sweep stay recoverable.
  function test_nonResweepableRecoverAfterSweep() public {
    (address recovery, uint256 recoveryPk) = makeAddrAndKey("recovery");
    SIPA deposit = _deployWithArgs(recovery, pool, false);
    deposit.sweep(address(token), relayer, subsidyManager, _fund(deposit, DEPOSIT_AMOUNT));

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
    deposit.sweep(address(token), relayer, subsidyManager, _emptyProof());
  }

  // The bare implementation has no immutable args and must stay inert.
  function test_implementationRevertsAsNotClone() public {
    vm.expectRevert(Errors.SIPA__NotClone.selector);
    implementation.sweep(address(token), relayer, subsidyManager, _emptyProof());

    vm.expectRevert(Errors.SIPA__NotClone.selector);
    implementation.recipientCommitment();
  }

  // ---------------------------------------------------------------------------
  // Funder screening
  // ---------------------------------------------------------------------------

  function test_sweepRevertsOnSanctionedFunder() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    FundingProof memory proof = _fund(deposit, DEPOSIT_AMOUNT);
    sanctions.setSanctioned(funder, true);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPA__SanctionedFunder.selector, funder));
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  // One proven transfer backs at most one sweep: replaying the proof against a refilled balance must fail, or a
  // second funder's money would be relayed under the first funder's screening.
  function test_sweepRevertsOnReplayedFundingProof() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    FundingProof memory proof = _fund(deposit, DEPOSIT_AMOUNT);
    deposit.sweep(address(token), relayer, subsidyManager, proof);

    token.mint(address(deposit), DEPOSIT_AMOUNT);
    vm.expectRevert(Errors.SIPA__FundingAlreadyUsed.selector);
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  function test_sweepRevertsOnTransferToOtherRecipient() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    address other = makeAddr("other");
    FundingProof memory proof =
      FundingProofFixture.register(nextProofBlock--, address(token), funder, other, DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.FundingProofLib__WrongRecipient.selector, address(deposit), other));
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  function test_sweepRevertsOnTransferOfOtherToken() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);
    address otherToken = makeAddr("otherToken");
    FundingProof memory proof =
      FundingProofFixture.register(nextProofBlock--, otherToken, funder, address(deposit), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.FundingProofLib__WrongToken.selector, address(token), otherToken));
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  function test_sweepRevertsOnNonTransferLog() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    // Right shape, wrong event signature.
    bytes32[] memory topics = new bytes32[](3);
    topics[0] = keccak256("Approval(address,address,uint256)");
    topics[1] = bytes32(uint256(uint160(funder)));
    topics[2] = bytes32(uint256(uint160(address(deposit))));
    bytes[] memory logs = new bytes[](1);
    logs[0] = FundingProofFixture.encodeLog(address(token), topics, abi.encode(DEPOSIT_AMOUNT));
    FundingProof memory proof = FundingProofFixture.registerLogs(nextProofBlock--, logs, 0);

    vm.expectRevert(Errors.FundingProofLib__NotAnERC20Transfer.selector);
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  // Same signature but four topics: an ERC-721 Transfer must not pass as an ERC-20 funding.
  function test_sweepRevertsOnErc721StyleTransfer() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    bytes32[] memory topics = new bytes32[](4);
    topics[0] = FundingProofFixture.TRANSFER_TOPIC;
    topics[1] = bytes32(uint256(uint160(funder)));
    topics[2] = bytes32(uint256(uint160(address(deposit))));
    topics[3] = bytes32(DEPOSIT_AMOUNT);
    bytes[] memory logs = new bytes[](1);
    logs[0] = FundingProofFixture.encodeLog(address(token), topics, "");
    FundingProof memory proof = FundingProofFixture.registerLogs(nextProofBlock--, logs, 0);

    vm.expectRevert(Errors.FundingProofLib__NotAnERC20Transfer.selector);
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  function test_sweepRevertsOnTamperedHeader() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    FundingProof memory proof = _fund(deposit, DEPOSIT_AMOUNT);
    bytes32 registered = keccak256(proof.header);
    proof.header[0] = bytes1(uint8(proof.header[0]) ^ 0xff);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.FundingProofLib__HeaderMismatch.selector, registered, keccak256(proof.header))
    );
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  // A block number nothing registered a hash for: outside the BLOCKHASH window with no history contract deployed.
  function test_sweepRevertsOnUnknownBlock() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    FundingProof memory proof = _fund(deposit, DEPOSIT_AMOUNT);
    proof.blockNumber = 5;

    vm.expectRevert(abi.encodeWithSelector(Errors.FundingProofLib__UnknownBlockHash.selector, 5));
    deposit.sweep(address(token), relayer, subsidyManager, proof);
  }

  // The proven log does not have to be the receipt's first: fund via the second log of a two-log receipt.
  function test_sweepAcceptsLaterLogIndex() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    bytes[] memory logs = new bytes[](2);
    logs[0] = FundingProofFixture.encodeTransferLog(address(token), funder, makeAddr("other"), 1);
    logs[1] = FundingProofFixture.encodeTransferLog(address(token), funder, address(deposit), DEPOSIT_AMOUNT);
    FundingProof memory proof = FundingProofFixture.registerLogs(nextProofBlock--, logs, 1);

    deposit.sweep(address(token), relayer, subsidyManager, proof);
    assertEq(portal.lastAmount(), DEPOSIT_AMOUNT);
  }

  // Multi-node trie walk: the funding receipt is the second of two in its block (branch + leaf proof, rlp(1) key).
  function test_sweepAcceptsSecondReceiptInBlock() public {
    SIPA deposit = _deploy(makeAddr("recovery"));
    token.mint(address(deposit), DEPOSIT_AMOUNT);

    bytes[] memory otherLogs = new bytes[](1);
    otherLogs[0] = FundingProofFixture.encodeTransferLog(address(token), funder, makeAddr("other"), 1);
    bytes[] memory fundingLogs = new bytes[](1);
    fundingLogs[0] = FundingProofFixture.encodeTransferLog(address(token), funder, address(deposit), DEPOSIT_AMOUNT);

    FundingProof memory proof = FundingProofFixture.registerTwoReceipts(
      nextProofBlock--, FundingProofFixture.encodeReceipt(otherLogs), FundingProofFixture.encodeReceipt(fundingLogs), 1
    );

    deposit.sweep(address(token), relayer, subsidyManager, proof);
    assertEq(portal.lastAmount(), DEPOSIT_AMOUNT);
  }

  // ---------------------------------------------------------------------------
  // Recovery
  // ---------------------------------------------------------------------------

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
