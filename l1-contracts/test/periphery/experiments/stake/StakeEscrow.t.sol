// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {EscrowBase} from "@periphery/EscrowBase.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {FixedRatePriceOracle} from "@periphery/experiments/stake/FixedRatePriceOracle.sol";
import {FixedRateSwapper} from "@periphery/experiments/stake/FixedRateSwapper.sol";
import {StakeErrors} from "@periphery/experiments/stake/StakeErrors.sol";
import {StakeEscrow} from "@periphery/experiments/stake/StakeEscrow.sol";
import {StakeEscrowFactory} from "@periphery/experiments/stake/StakeEscrowFactory.sol";
import {StakeRoute} from "@periphery/experiments/stake/StakeTypes.sol";
import {IStakePriceOracle} from "@periphery/experiments/stake/interfaces/IStakePriceOracle.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";
import {EscrowRecoveryTestBase} from "@test/periphery/EscrowRecoveryTestBase.sol";
import {MockDaiPortal} from "@test/periphery/experiments/stake/mocks/MockDaiPortal.sol";
import {MockStakeVault} from "@test/periphery/experiments/stake/mocks/MockStakeVault.sol";

contract StakeEscrowTest is EscrowRecoveryTestBase {
  uint256 internal constant AMOUNT = 2500e18;
  uint256 internal constant TIP = 5e18;
  uint256 internal constant BUY_RATE = 50e18;
  uint256 internal constant SELL_RATE = 2e16;
  bytes32 internal constant NONCE = keccak256("nonce");
  bytes32 internal constant RECOVERY_NONCE = keccak256("recovery-nonce");
  bytes32 internal constant COMMITMENT = keccak256("recipient-commitment");

  TestERC20 internal dai;
  TestERC20 internal aztec;
  MockStakeVault internal vault;
  FixedRateSwapper internal buySwapper;
  FixedRateSwapper internal sellSwapper;
  MockDaiPortal internal portal;
  FixedRatePriceOracle internal oracle;
  StakeEscrowFactory internal factory;

  address internal relayer = makeAddr("relayer");
  address internal stakingAccount = makeAddr("stakingAccount");

  function setUp() public override {
    super.setUp();

    dai = new TestERC20("DAI", "DAI", address(this));
    aztec = new TestERC20("AZTEC", "AZTEC", address(this));
    vault = new MockStakeVault(IERC20(address(aztec)));
    buySwapper = new FixedRateSwapper(IERC20(address(dai)), IERC20(address(aztec)), BUY_RATE, address(this));
    sellSwapper = new FixedRateSwapper(IERC20(address(aztec)), IERC20(address(dai)), SELL_RATE, address(this));
    portal = new MockDaiPortal(IERC20(address(dai)));
    oracle = new FixedRatePriceOracle(SELL_RATE, 3000e18, address(this));
    aztec.mint(address(buySwapper), 1_000_000_000e18);
    dai.mint(address(sellSwapper), 1_000_000_000e18);

    factory = new StakeEscrowFactory(_route());
  }

  function test_StakeSwapsAndDepositsSharesToReceiver() external {
    StakeEscrow.Args memory args = _stakeArgs(0);
    address escrow = factory.predictEscrowAddress(args);
    dai.mint(escrow, AMOUNT);

    uint256 expectedAssets = ((AMOUNT - TIP) * BUY_RATE) / 1e18;
    vm.expectEmit(true, true, true, true, escrow);
    emit StakeEscrow.StakeEscrowStaked(stakingAccount, relayer, AMOUNT - TIP, expectedAssets);
    vm.prank(relayer);
    assertEq(factory.deployAndExecute(args), escrow);

    assertEq(vault.balanceOf(stakingAccount), expectedAssets);
    assertEq(vault.totalAssets(), expectedAssets);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(escrow), 0);
    assertEq(aztec.balanceOf(escrow), 0);
  }

  function test_StakeIsANoOpWhileOnlyTheTipIsFunded() external {
    StakeEscrow.Args memory args = _stakeArgs(0);
    address escrow = factory.predictEscrowAddress(args);
    dai.mint(escrow, TIP);

    vm.prank(relayer);
    assertEq(factory.deployAndExecute(args), escrow);

    assertEq(escrow.code.length, 0);
    assertEq(dai.balanceOf(escrow), TIP);
  }

  function test_StakeRevertsBelowMinSharesAndDaiIsRecoverable() external {
    uint256 minShares = ((AMOUNT - TIP) * BUY_RATE) / 1e18 + 1;
    StakeEscrow.Args memory args = _stakeArgs(minShares);
    address escrow = factory.predictEscrowAddress(args);
    dai.mint(escrow, AMOUNT);

    vm.expectRevert(
      abi.encodeWithSelector(StakeErrors.StakeEscrow__InsufficientSharesOut.selector, minShares - 1, minShares)
    );
    vm.prank(relayer);
    factory.deployAndExecute(args);
    assertEq(escrow.code.length, 0);

    factory.deploy(args);
    address target = makeAddr("target");
    uint256 deadline = block.timestamp + 1 hours;
    bytes memory signature = _signRecoverERC20(escrow, target, address(dai), RECOVERY_NONCE, deadline);
    StakeEscrow(escrow)
      .recoverERC20(RECOVERY_SALT, address(account), signature, target, address(dai), RECOVERY_NONCE, deadline);

    assertEq(dai.balanceOf(target), AMOUNT);
  }

  function test_StakeRevertsWhenTheSwapperIsDry() external {
    buySwapper.withdraw(IERC20(address(aztec)), address(this), aztec.balanceOf(address(buySwapper)));
    StakeEscrow.Args memory args = _stakeArgs(0);
    dai.mint(factory.predictEscrowAddress(args), AMOUNT);

    vm.expectRevert();
    vm.prank(relayer);
    factory.deployAndExecute(args);
  }

  function test_UnstakeRedeemsSharesSellsAndDepositsPrivately() external {
    uint256 shares = _sharesFor(stakingAccount, 100_000e18);
    StakeEscrow.Args memory args = _unstakeArgs(0);
    address escrow = factory.predictEscrowAddress(args);
    vm.prank(stakingAccount);
    vault.transfer(escrow, shares);

    uint256 expectedDai = (100_000e18 * SELL_RATE) / 1e18 - TIP;
    vm.expectEmit(true, true, true, true, escrow);
    emit StakeEscrow.StakeEscrowUnstaked(COMMITMENT, relayer, expectedDai);
    vm.prank(relayer);
    factory.deployAndExecute(args);

    assertEq(portal.lastRecipientCommitment(), COMMITMENT);
    assertEq(portal.lastAmount(), expectedDai);
    assertEq(dai.balanceOf(address(portal)), expectedDai);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(vault.balanceOf(escrow), 0);
    assertEq(aztec.balanceOf(escrow), 0);
  }

  function test_UnstakeSettlesAssetsPaidInByAnExitQueue() external {
    StakeEscrow.Args memory args = _unstakeArgs(0);
    address escrow = factory.predictEscrowAddress(args);
    aztec.mint(escrow, 50_000e18);

    vm.prank(relayer);
    factory.deployAndExecute(args);

    assertEq(portal.lastAmount(), (50_000e18 * SELL_RATE) / 1e18 - TIP);
  }

  function test_UnstakeIsANoOpWhenEmpty() external {
    StakeEscrow.Args memory args = _unstakeArgs(0);
    vm.prank(relayer);
    address escrow = factory.deployAndExecute(args);
    assertEq(escrow.code.length, 0);
  }

  function test_UnstakeRevertsBelowMinDaiOut() external {
    StakeEscrow.Args memory args = _unstakeArgs(type(uint256).max);
    aztec.mint(factory.predictEscrowAddress(args), 50_000e18);

    vm.expectPartialRevert(StakeErrors.StakeEscrow__InsufficientDaiOut.selector);
    vm.prank(relayer);
    factory.deployAndExecute(args);
  }

  function test_UnstakeRevertsWhenProceedsDoNotCoverTheTip() external {
    StakeEscrow.Args memory args = _unstakeArgs(0);
    args.relayerTip = 1_000_000e18;
    aztec.mint(factory.predictEscrowAddress(args), 1e18);

    vm.expectRevert(StakeErrors.StakeEscrow__NothingToMove.selector);
    vm.prank(relayer);
    factory.deployAndExecute(args);
  }

  function test_UnknownRouteReverts() external {
    StakeEscrow.Args memory args = _stakeArgs(0);
    args.route = 7;
    dai.mint(factory.predictEscrowAddress(args), AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(StakeErrors.StakeEscrow__UnknownRoute.selector, uint8(7)));
    factory.deployAndExecute(args);
  }

  function test_OnlyTheFactoryExecutes() external {
    address escrow = factory.deploy(_stakeArgs(0));
    vm.expectRevert(EscrowBase.EscrowBase__NotFactory.selector);
    StakeEscrow(escrow).execute(relayer);
  }

  function test_ConstructorRejectsMismatchedSwappers() external {
    StakeRoute memory r = _route();
    r.buySwapper = IStakeSwapper(address(sellSwapper));
    vm.expectRevert(StakeErrors.StakeEscrow__BuySwapperMismatch.selector);
    new StakeEscrow(r);

    r = _route();
    r.sellSwapper = IStakeSwapper(address(buySwapper));
    vm.expectRevert(StakeErrors.StakeEscrow__SellSwapperMismatch.selector);
    new StakeEscrow(r);
  }

  function test_ConstructorRejectsAPortalForAnotherAsset() external {
    StakeRoute memory r = _route();
    r.daiPortal = IOxidePortal(address(new MockDaiPortal(IERC20(address(aztec)))));
    vm.expectRevert(StakeErrors.StakeEscrow__PortalUnderlyingMismatch.selector);
    new StakeEscrow(r);
  }

  function test_ConstructorRejectsAZeroRoute() external {
    StakeRoute memory r = _route();
    r.vault = IERC4626(address(0));
    vm.expectRevert(StakeErrors.StakeEscrow__ZeroStakeRoute.selector);
    new StakeEscrow(r);
  }

  function test_EscrowAddressCommitsToEveryArg() external {
    StakeEscrow.Args memory args = _stakeArgs(0);
    address base = factory.predictEscrowAddress(args);
    args.receiver = makeAddr("other");
    assertTrue(factory.predictEscrowAddress(args) != base);
  }

  function test_FixedRateSwapperRefusesMainnet() external {
    vm.chainId(1);
    vm.expectRevert(StakeErrors.FixedRateSwapper__TestnetOnly.selector);
    new FixedRateSwapper(IERC20(address(dai)), IERC20(address(aztec)), BUY_RATE, address(this));
  }

  function test_FixedRateSwapperEnforcesMinOutAndOwnership() external {
    vm.expectRevert(abi.encodeWithSelector(StakeErrors.FixedRateSwapper__InsufficientOutput.selector, 50e18, 51e18));
    buySwapper.swap(1e18, 51e18, address(this));

    vm.prank(relayer);
    vm.expectRevert();
    buySwapper.setRate(1);

    buySwapper.setRate(1e18);
    assertEq(buySwapper.quote(3e18), 3e18);
  }

  function _route() internal view returns (StakeRoute memory) {
    return StakeRoute({
      dai: IERC20(address(dai)),
      vault: IERC4626(address(vault)),
      buySwapper: IStakeSwapper(address(buySwapper)),
      sellSwapper: IStakeSwapper(address(sellSwapper)),
      daiPortal: IOxidePortal(address(portal)),
      priceOracle: IStakePriceOracle(address(oracle)),
      finishGas: 500_000,
      finishTipMarginBps: 2000,
      finishMaxSlippageBps: 200
    });
  }

  function _stakeArgs(uint256 _minOut) internal view returns (StakeEscrow.Args memory) {
    return StakeEscrow.Args({
      route: 0,
      receiver: stakingAccount,
      recipientCommitment: bytes32(0),
      minOut: _minOut,
      recoveryCommitment: RecoveryCommitmentLib.deriveRecoveryCommitment(RECOVERY_SALT, address(account)),
      relayerTip: TIP,
      nonce: NONCE
    });
  }

  function _unstakeArgs(uint256 _minOut) internal view returns (StakeEscrow.Args memory) {
    return StakeEscrow.Args({
      route: 1,
      receiver: address(0),
      recipientCommitment: COMMITMENT,
      minOut: _minOut,
      recoveryCommitment: RecoveryCommitmentLib.deriveRecoveryCommitment(RECOVERY_SALT, address(account)),
      relayerTip: TIP,
      nonce: NONCE
    });
  }

  function _sharesFor(address _owner, uint256 _assets) internal returns (uint256 shares) {
    aztec.mint(address(this), _assets);
    aztec.approve(address(vault), _assets);
    shares = vault.deposit(_assets, _owner);
  }
}
