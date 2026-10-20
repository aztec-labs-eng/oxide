// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {SenderCreator} from "@account-abstraction/contracts/core/SenderCreator.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {FixedRatePriceOracle} from "@periphery/experiments/stake/FixedRatePriceOracle.sol";
import {FixedRateSwapper} from "@periphery/experiments/stake/FixedRateSwapper.sol";
import {StakeErrors} from "@periphery/experiments/stake/StakeErrors.sol";
import {StakeEscrow} from "@periphery/experiments/stake/StakeEscrow.sol";
import {StakeEscrowFactory} from "@periphery/experiments/stake/StakeEscrowFactory.sol";
import {StakeRoute} from "@periphery/experiments/stake/StakeTypes.sol";
import {IStakePriceOracle} from "@periphery/experiments/stake/interfaces/IStakePriceOracle.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";
import {AccountSignatures} from "@test/helpers/AccountSignatures.sol";
import {MockDaiPortal} from "@test/periphery/experiments/stake/mocks/MockDaiPortal.sol";
import {MockExitQueue} from "@test/periphery/experiments/stake/mocks/MockExitQueue.sol";
import {MockStakeVault} from "@test/periphery/experiments/stake/mocks/MockStakeVault.sol";

contract StakeEscrowUserOpTest is Test {
  struct Call {
    address target;
    uint256 value;
    bytes data;
  }

  bytes32 internal constant BATCH_MODE = bytes32(uint256(0x01) << 248);
  uint256 internal constant SELL_RATE = 2e16;
  uint256 internal constant ETH_RATE = 3000e18;
  uint256 internal constant TIP = 5e18;
  uint256 internal constant FINISH_GAS = 500_000;
  uint16 internal constant MARGIN_BPS = 2000;
  uint16 internal constant SLIPPAGE_BPS = 200;
  bytes32 internal constant COMMITMENT = keccak256("recipient-commitment");

  IEntryPoint internal entryPoint = ERC4337Utils.ENTRYPOINT_V08;
  TestERC20 internal dai;
  TestERC20 internal aztec;
  MockStakeVault internal vault;
  FixedRateSwapper internal buySwapper;
  FixedRateSwapper internal sellSwapper;
  FixedRatePriceOracle internal oracle;
  MockDaiPortal internal portal;
  MockExitQueue internal queue;
  StakeEscrowFactory internal factory;
  OxideAccountFactory internal accountFactory;

  address internal relayer = makeAddr("relayer");
  address internal bootstrap;
  uint256 internal bootstrapKey;
  address internal stakingAccount;

  function setUp() public {
    vm.etch(address(entryPoint), address(new EntryPoint()).code);
    address senderCreator = address(EntryPoint(payable(address(entryPoint))).senderCreator());
    vm.prank(address(entryPoint));
    SenderCreator creator = new SenderCreator();
    vm.etch(senderCreator, address(creator).code);
    dai = new TestERC20("DAI", "DAI", address(this));
    aztec = new TestERC20("AZTEC", "AZTEC", address(this));
    vault = new MockStakeVault(IERC20(address(aztec)));
    buySwapper = new FixedRateSwapper(IERC20(address(dai)), IERC20(address(aztec)), 50e18, address(this));
    sellSwapper = new FixedRateSwapper(IERC20(address(aztec)), IERC20(address(dai)), SELL_RATE, address(this));
    oracle = new FixedRatePriceOracle(SELL_RATE, ETH_RATE, address(this));
    portal = new MockDaiPortal(IERC20(address(dai)));
    queue = new MockExitQueue(IERC4626(address(vault)));
    dai.mint(address(sellSwapper), 1_000_000_000e18);
    factory = new StakeEscrowFactory(
      StakeRoute({
        dai: IERC20(address(dai)),
        vault: IERC4626(address(vault)),
        buySwapper: IStakeSwapper(address(buySwapper)),
        sellSwapper: IStakeSwapper(address(sellSwapper)),
        daiPortal: IOxidePortal(address(portal)),
        priceOracle: IStakePriceOracle(address(oracle)),
        finishGas: FINISH_GAS,
        finishTipMarginBps: MARGIN_BPS,
        finishMaxSlippageBps: SLIPPAGE_BPS
      })
    );

    accountFactory = new OxideAccountFactory();
    (bootstrap, bootstrapKey) = makeAddrAndKey("staking-bootstrap");
    stakingAccount = accountFactory.predictAccountAddress(bootstrap);
    _sharesFor(stakingAccount, 100_000e18);
  }

  function test_UnstakeRunsTheSignedInstructionAndDepositsInOneTransaction() external {
    uint256 shares = vault.balanceOf(stakingAccount);
    StakeEscrow.Args memory args = _args(1, TIP, 0, "unstake");
    address escrow = factory.predictEscrowAddress(args);
    Call[] memory calls = new Call[](2);
    calls[0] = Call(address(vault), 0, abi.encodeCall(IERC20.transfer, (escrow, shares)));
    calls[1] = Call(address(factory), 0, abi.encodeCall(StakeEscrowFactory.confirmLeg, (escrow)));
    PackedUserOperation memory op = _signedOp(calls, 0, true);

    assertEq(stakingAccount.code.length, 0);
    vm.prank(relayer);
    assertEq(factory.runWithUserOp(op, args), escrow);

    uint256 expectedDai = (100_000e18 * SELL_RATE) / 1e18 - TIP;
    assertGt(stakingAccount.code.length, 0);
    assertEq(vault.balanceOf(stakingAccount), 0);
    assertEq(portal.lastRecipientCommitment(), COMMITMENT);
    assertEq(portal.lastAmount(), expectedDai);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(entryPoint.getNonce(stakingAccount, 0), 1);
  }

  function test_ACopiedInstructionRunOutsideTheFactoryMovesNothing() external {
    StakeEscrow.Args memory args = _args(1, TIP, 0, "unstake");
    address escrow = factory.predictEscrowAddress(args);
    PackedUserOperation memory op = _signedOp(_unstakeCalls(escrow, vault.balanceOf(stakingAccount)), 0, true);

    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0] = op;
    vm.prank(relayer, relayer);
    entryPoint.handleOps(ops, payable(relayer));

    assertEq(vault.balanceOf(escrow), 0);
    assertEq(vault.balanceOf(stakingAccount), 100_000e18);
  }

  function test_AnInstructionFromAnotherAccountIsRejected() external {
    StakeEscrow.Args memory args = _args(1, TIP, 0, "unstake");
    args.receiver = makeAddr("someone-else");
    address escrow = factory.predictEscrowAddress(args);
    PackedUserOperation memory op = _signedOp(_unstakeCalls(escrow, 1e18), 0, true);

    vm.expectRevert(
      abi.encodeWithSelector(StakeErrors.StakeEscrowFactory__WrongAccount.selector, stakingAccount, args.receiver)
    );
    factory.runWithUserOp(op, args);
  }

  function test_AnInstructionThatDoesNotConfirmItsEscrowRevertsEverything() external {
    StakeEscrow.Args memory args = _args(1, TIP, 0, "unstake");
    address escrow = factory.predictEscrowAddress(args);
    StakeEscrow.Args memory other = _args(1, TIP, 0, "other");
    address otherEscrow = factory.predictEscrowAddress(other);
    PackedUserOperation memory op = _signedOp(_unstakeCalls(otherEscrow, 1e18), 0, true);

    vm.expectRevert(abi.encodeWithSelector(StakeErrors.StakeEscrowFactory__LegNotConfirmed.selector, escrow));
    factory.runWithUserOp(op, args);
  }

  function test_AStarvedInstructionPaysNoTip() external {
    StakeEscrow.Args memory args = _args(1, TIP, 0, "unstake");
    address escrow = factory.predictEscrowAddress(args);
    PackedUserOperation memory op =
      _signedOpWithCallGas(_unstakeCalls(escrow, vault.balanceOf(stakingAccount)), 0, true, 30_000);

    vm.expectRevert(abi.encodeWithSelector(StakeErrors.StakeEscrowFactory__LegNotConfirmed.selector, escrow));
    vm.prank(relayer);
    factory.runWithUserOp(op, args);
    assertEq(vault.balanceOf(stakingAccount), 100_000e18);
  }

  function test_OnlyTheLegsAccountConfirmsIt() external {
    vm.expectRevert(
      abi.encodeWithSelector(StakeErrors.StakeEscrowFactory__NotCurrentLeg.selector, address(1), address(this))
    );
    factory.confirmLeg(address(1));
  }

  function test_PaidCallJoinsTheQueueAndReturnsTheChange() external {
    StakeEscrow.Args memory paid = _args(3, TIP, 0, "paid-call");
    address paidEscrow = factory.predictEscrowAddress(paid);
    dai.mint(paidEscrow, TIP + 3e18);
    StakeEscrow.Args memory finish = _args(2, 50e18, 0, "finish");
    address finishEscrow = factory.predictEscrowAddress(finish);
    uint256 shares = vault.balanceOf(stakingAccount);

    Call[] memory calls = new Call[](4);
    calls[0] = Call(address(vault), 0, abi.encodeCall(IERC20.approve, (address(queue), shares)));
    calls[1] = Call(address(queue), 0, abi.encodeCall(MockExitQueue.request, (shares, finishEscrow)));
    calls[2] = Call(address(factory), 0, abi.encodeCall(StakeEscrowFactory.registerFinish, (finish)));
    calls[3] = Call(address(factory), 0, abi.encodeCall(StakeEscrowFactory.confirmLeg, (paidEscrow)));
    PackedUserOperation memory op = _signedOp(calls, 0, true);

    vm.expectEmit(true, true, true, true, address(factory));
    emit StakeEscrowFactory.FinishRegistered(finishEscrow, finish);
    vm.prank(relayer);
    factory.runWithUserOp(op, paid);

    assertEq(vault.balanceOf(address(queue)), shares);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(portal.lastAmount(), 3e18);
    assertEq(portal.lastRecipientCommitment(), COMMITMENT);
  }

  function test_PaidCallGivesDustChangeToTheRelayer() external {
    StakeEscrow.Args memory paid = _args(3, TIP, 0, "paid-call");
    address paidEscrow = factory.predictEscrowAddress(paid);
    dai.mint(paidEscrow, TIP + 1e16);
    Call[] memory calls = new Call[](1);
    calls[0] = Call(address(factory), 0, abi.encodeCall(StakeEscrowFactory.confirmLeg, (paidEscrow)));

    PackedUserOperation memory op = _signedOp(calls, 0, true);
    vm.prank(relayer);
    factory.runWithUserOp(op, paid);

    assertEq(dai.balanceOf(relayer), TIP + 1e16);
    assertEq(portal.depositCount(), 0);
  }

  function test_APaidCallRunsOnlyWithItsInstruction() external {
    StakeEscrow.Args memory paid = _args(3, TIP, 0, "paid-call");
    dai.mint(factory.predictEscrowAddress(paid), TIP + 3e18);

    vm.expectRevert(abi.encodeWithSelector(StakeErrors.StakeEscrowFactory__RouteNeedsUserOp.selector, uint8(3)));
    factory.deployAndExecute(paid);
  }

  function test_OnlyFinishArgsAreRegistered() external {
    vm.expectRevert(abi.encodeWithSelector(StakeErrors.StakeEscrowFactory__NotAFinishRoute.selector, uint8(1)));
    factory.registerFinish(_args(1, TIP, 0, "unstake"));
  }

  function test_NowAndLaterInOneInstructionThenAnyoneFinishes() external {
    StakeEscrow.Args memory now_ = _args(1, TIP, 0, "now");
    address nowEscrow = factory.predictEscrowAddress(now_);
    StakeEscrow.Args memory finish = _args(2, 50e18, 0, "later");
    address finishEscrow = factory.predictEscrowAddress(finish);

    Call[] memory calls = new Call[](5);
    calls[0] = Call(address(vault), 0, abi.encodeCall(IERC20.transfer, (nowEscrow, 40_000e18)));
    calls[1] = Call(address(vault), 0, abi.encodeCall(IERC20.approve, (address(queue), 60_000e18)));
    calls[2] = Call(address(queue), 0, abi.encodeCall(MockExitQueue.request, (60_000e18, finishEscrow)));
    calls[3] = Call(address(factory), 0, abi.encodeCall(StakeEscrowFactory.registerFinish, (finish)));
    calls[4] = Call(address(factory), 0, abi.encodeCall(StakeEscrowFactory.confirmLeg, (nowEscrow)));

    PackedUserOperation memory op = _signedOp(calls, 0, true);
    vm.prank(relayer);
    factory.runWithUserOp(op, now_);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(portal.lastAmount(), (40_000e18 * SELL_RATE) / 1e18 - TIP);
    assertEq(vault.balanceOf(stakingAccount), 0);

    queue.fulfill(10);
    assertEq(aztec.balanceOf(finishEscrow), 60_000e18);

    vm.fee(10 gwei);
    address keeper = makeAddr("keeper");
    vm.prank(keeper);
    factory.deployAndExecute(finish);

    uint256 tip = _finishTip(50e18);
    assertEq(dai.balanceOf(keeper), tip);
    assertEq(portal.lastAmount(), (60_000e18 * SELL_RATE) / 1e18 - tip);
    assertEq(aztec.balanceOf(finishEscrow), 0);
  }

  function test_FinishAcceptsASaleUpTo2PercentBelowTheRecentPrice() external {
    StakeEscrow.Args memory finish = _args(2, 50e18, 0, "finish");
    address escrow = factory.predictEscrowAddress(finish);
    aztec.mint(escrow, 10_000e18);
    oracle.setRates((SELL_RATE * 10_000) / 9800, ETH_RATE);

    factory.deployAndExecute(finish);
    assertEq(aztec.balanceOf(escrow), 0);
  }

  function test_FinishRefusesASaleMoreThan2PercentBelowTheRecentPrice() external {
    StakeEscrow.Args memory finish = _args(2, 50e18, 0, "finish");
    address escrow = factory.predictEscrowAddress(finish);
    aztec.mint(escrow, 10_000e18);
    oracle.setRates((SELL_RATE * 10_000) / 9790, ETH_RATE);

    vm.expectPartialRevert(StakeErrors.FixedRateSwapper__InsufficientOutput.selector);
    factory.deployAndExecute(finish);

    oracle.setRates(SELL_RATE, ETH_RATE);
    factory.deployAndExecute(finish);
    assertEq(aztec.balanceOf(escrow), 0);
  }

  function test_FinishTipIsCostPlusMarginUpToItsMaximum() external {
    StakeEscrow.Args memory finish = _args(2, 1e18, 0, "finish");
    address escrow = factory.predictEscrowAddress(finish);
    aztec.mint(escrow, 10_000e18);
    vm.fee(100 gwei);

    vm.prank(relayer);
    factory.deployAndExecute(finish);
    assertEq(dai.balanceOf(relayer), 1e18);
  }

  function test_FinishIsANoOpWithoutAssets() external {
    StakeEscrow.Args memory finish = _args(2, 50e18, 0, "finish");
    address escrow = factory.deployAndExecute(finish);
    assertEq(escrow.code.length, 0);
  }

  function test_ALargeUnstakeDepositsInChunksUnderTheBridgeCap() external {
    _sharesFor(stakingAccount, 900_000e18);
    StakeEscrow.Args memory args = _args(1, TIP, 0, "unstake");
    address escrow = factory.predictEscrowAddress(args);
    PackedUserOperation memory op = _signedOp(_unstakeCalls(escrow, vault.balanceOf(stakingAccount)), 0, true);
    vm.prank(relayer);
    factory.runWithUserOp(op, args);

    uint256 total = (1_000_000e18 * SELL_RATE) / 1e18 - TIP;
    uint256 count = portal.depositCount();
    assertEq(count, (total + OxideConstants.TX_AMOUNT_CAP - 1) / OxideConstants.TX_AMOUNT_CAP);
    uint256 sum;
    for (uint256 i; i < count; i++) {
      uint256 amount = portal.amounts(i);
      assertLe(amount, OxideConstants.TX_AMOUNT_CAP);
      sum += amount;
    }
    assertEq(sum, total);
  }

  function test_ARetryAfterARevertReusesTheSameNonce() external {
    StakeEscrow.Args memory args = _args(1, TIP, type(uint256).max, "unstake");
    address escrow = factory.predictEscrowAddress(args);
    PackedUserOperation memory op = _signedOp(_unstakeCalls(escrow, vault.balanceOf(stakingAccount)), 0, true);

    vm.expectPartialRevert(StakeErrors.StakeEscrow__InsufficientDaiOut.selector);
    factory.runWithUserOp(op, args);
    assertEq(entryPoint.getNonce(stakingAccount, 0), 0);
    assertEq(vault.balanceOf(stakingAccount), 100_000e18);
  }

  function _finishTip(uint256 _max) internal view returns (uint256) {
    uint256 cost = (FINISH_GAS * block.basefee * ETH_RATE) / 1e18;
    uint256 tip = (cost * (10_000 + MARGIN_BPS)) / 10_000;
    return tip < _max ? tip : _max;
  }

  function _unstakeCalls(address _escrow, uint256 _shares) internal view returns (Call[] memory calls) {
    calls = new Call[](2);
    calls[0] = Call(address(vault), 0, abi.encodeCall(IERC20.transfer, (_escrow, _shares)));
    calls[1] = Call(address(factory), 0, abi.encodeCall(StakeEscrowFactory.confirmLeg, (_escrow)));
  }

  function _args(uint8 _route, uint256 _tip, uint256 _minOut, string memory _nonce)
    internal
    view
    returns (StakeEscrow.Args memory)
  {
    return StakeEscrow.Args({
      route: _route,
      receiver: _route == 2 ? address(0) : stakingAccount,
      recipientCommitment: COMMITMENT,
      minOut: _minOut,
      recoveryCommitment: RecoveryCommitmentLib.deriveRecoveryCommitment(keccak256("salt"), bootstrap),
      relayerTip: _tip,
      nonce: keccak256(bytes(_nonce))
    });
  }

  function _signedOp(Call[] memory _calls, uint192 _key, bool _deploy)
    internal
    view
    returns (PackedUserOperation memory)
  {
    return _signedOpWithCallGas(_calls, _key, _deploy, 2_000_000);
  }

  function _signedOpWithCallGas(Call[] memory _calls, uint192 _key, bool _deploy, uint128 _callGas)
    internal
    view
    returns (PackedUserOperation memory op)
  {
    op.sender = stakingAccount;
    op.nonce = entryPoint.getNonce(stakingAccount, _key);
    if (_deploy && stakingAccount.code.length == 0) {
      op.initCode = abi.encodePacked(address(accountFactory), abi.encodeCall(OxideAccountFactory.deploy, (bootstrap)));
    }
    op.callData = abi.encodeWithSignature("execute(bytes32,bytes)", BATCH_MODE, abi.encode(_calls));
    op.accountGasLimits = bytes32((uint256(500_000) << 128) | _callGas);
    op.preVerificationGas = 50_000;
    op.gasFees = bytes32(0);
    op.signature = AccountSignatures.k1(bootstrapKey, _userOpHash(op));
  }

  function _userOpHash(PackedUserOperation memory _op) internal view returns (bytes32) {
    (bool ok, bytes memory out) = address(entryPoint)
      .staticcall(
        abi.encodeWithSignature("getUserOpHash((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes))", _op)
      );
    require(ok);
    return abi.decode(out, (bytes32));
  }

  function _sharesFor(address _owner, uint256 _assets) internal {
    aztec.mint(address(this), _assets);
    aztec.approve(address(vault), _assets);
    vault.deposit(_assets, _owner);
  }
}
