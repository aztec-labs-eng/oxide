// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {IHaveVersion, IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {FeePool} from "@periphery/fee_pool/FeePool.sol";
import {FPCFunderFeePool} from "@periphery/fpc_funder/FPCFunderFeePool.sol";
import {IFeePool} from "@periphery/interfaces/IFeePool.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@periphery/Errors.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";
import {FPCFunderBase} from "./FPCFunderDAI.t.sol";

contract FPCFunderFeePoolTest is FPCFunderBase {
  uint256 internal constant POOL_MIN_FUNDABLE_BALANCE = 500e18;
  uint192 internal constant NO_RATE_CAP = type(uint192).max;
  bytes32 internal constant MOCK_DEPOSIT_KEY = bytes32(uint256(0xAB));
  uint256 internal constant MOCK_DEPOSIT_INDEX = 7;

  FeePool internal pool;
  FPCFunderFeePool internal funder;

  function setUp() public override {
    super.setUp();
    registry.setCanonicalRollup(IHaveVersion(address(rollup)));
    pool = new FeePool(address(this), IERC20(FEE_ASSET));
    funder =
      new FPCFunderFeePool(IRegistry(address(registry)), ROLLUP_VERSION, BENEFICIARY, pool, POOL_MIN_FUNDABLE_BALANCE);
    _appendSpender(NO_RATE_CAP);
  }

  function test_constructor_resolvesTheRollupAndItsFeeAsset() external view {
    assertEq(address(funder.ROLLUP()), address(rollup));
    assertEq(address(funder.FEE_ASSET()), FEE_ASSET);
    assertEq(address(funder.FEE_JUICE_PORTAL()), address(feeJuicePortal));
  }

  function test_constructor_revertsOnAZeroBeneficiary() external {
    vm.expectRevert(Errors.FPCFunder__ZeroBeneficiary.selector);
    new FPCFunderFeePool(IRegistry(address(registry)), ROLLUP_VERSION, bytes32(0), pool, POOL_MIN_FUNDABLE_BALANCE);
  }

  function test_constructor_revertsOnAZeroMinimum() external {
    vm.expectRevert(Errors.FPCFunder__ZeroMinimumBalance.selector);
    new FPCFunderFeePool(IRegistry(address(registry)), ROLLUP_VERSION, BENEFICIARY, pool, 0);
  }

  function test_constructor_revertsOnAPoolOfAnotherToken() external {
    MintableToken other = new MintableToken("Other", "OTHER", 18);
    FeePool otherPool = new FeePool(address(this), IERC20(address(other)));
    vm.expectRevert(
      abi.encodeWithSelector(Errors.FPCFunder__FeePoolTokenNotFeeAsset.selector, address(other), FEE_ASSET)
    );
    new FPCFunderFeePool(
      IRegistry(address(registry)), ROLLUP_VERSION, BENEFICIARY, otherPool, POOL_MIN_FUNDABLE_BALANCE
    );
  }

  function test_depositAsFeeJuice_depositsThePoolFunds() external {
    feeAsset.mint(address(pool), 10_000e18);

    vm.expectEmit(address(funder));
    emit FPCFunderFeePool.Funded(10_000e18, MOCK_DEPOSIT_KEY, MOCK_DEPOSIT_INDEX);
    (bytes32 key, uint256 index) = funder.depositAsFeeJuice();

    assertEq(key, MOCK_DEPOSIT_KEY);
    assertEq(index, MOCK_DEPOSIT_INDEX);
    assertEq(feeJuicePortal.lastTo(), BENEFICIARY);
    assertEq(feeJuicePortal.lastAmount(), 10_000e18);
    assertEq(feeJuicePortal.lastSecretHash(), OxideConstants.PORTAL_CONSTANT_SECRET_HASH);
  }

  function testFuzz_depositAsFeeJuice_depositsAllThePoolFunds(uint256 _poolBalance) external {
    _poolBalance = bound(_poolBalance, POOL_MIN_FUNDABLE_BALANCE, type(uint128).max);
    feeAsset.mint(address(pool), _poolBalance);

    assertEq(funder.fundableBalance(), _poolBalance);
    funder.depositAsFeeJuice();

    assertEq(feeAsset.balanceOf(address(feeJuicePortal)), _poolBalance);
    assertEq(feeAsset.balanceOf(address(pool)), 0);
    assertEq(feeAsset.balanceOf(address(funder)), 0);
  }

  function test_depositAsFeeJuice_spendsAtMostThePoolRateCap() external {
    _renounceTheFunder();
    uint192 rateCap = 2000e18;
    _appendSpender(rateCap);
    feeAsset.mint(address(pool), 10_000e18);

    assertEq(funder.fundableBalance(), rateCap);
    funder.depositAsFeeJuice();
    assertEq(feeAsset.balanceOf(address(pool)), 10_000e18 - rateCap);
    assertEq(funder.fundableBalance(), 0);
  }

  function test_depositAsFeeJuice_revertsBelowTheMinimumAndSucceedsAtIt() external {
    feeAsset.mint(address(pool), POOL_MIN_FUNDABLE_BALANCE - 1);

    assertEq(funder.fundableBalance(), 0);
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.FPCFunder__BalanceBelowMinimum.selector, POOL_MIN_FUNDABLE_BALANCE - 1, POOL_MIN_FUNDABLE_BALANCE
      )
    );
    funder.depositAsFeeJuice();

    feeAsset.mint(address(pool), 1);
    funder.depositAsFeeJuice();
    assertEq(feeAsset.balanceOf(address(pool)), 0);
  }

  function test_depositAsFeeJuice_keepsTheFundsWhenTheDepositReverts() external {
    feeAsset.mint(address(pool), 10_000e18);
    bytes memory failure = abi.encodeWithSignature("DepositFailed()");
    vm.mockCallRevert(
      address(feeJuicePortal), abi.encodeWithSelector(IFeeJuicePortal.depositToAztecPublic.selector), failure
    );

    vm.expectRevert(failure);
    funder.depositAsFeeJuice();
    assertEq(feeAsset.balanceOf(address(pool)), 10_000e18);
    assertEq(funder.fundableBalance(), 10_000e18);

    vm.clearMockedCalls();
    funder.depositAsFeeJuice();
    assertEq(feeAsset.balanceOf(address(pool)), 0);
  }

  function test_depositAsFeeJuice_revertsWhenTheRollupIsNotCanonical() external {
    feeAsset.mint(address(pool), 10_000e18);
    _replaceTheCanonicalRollup();

    assertEq(funder.fundableBalance(), 0);
    vm.expectRevert(Errors.FPCFunder__RollupNotCanonical.selector);
    funder.depositAsFeeJuice();
    assertEq(feeAsset.balanceOf(address(pool)), 10_000e18);
  }

  function test_renounce_removesTheFunderFromThePoolWhenTheRollupIsNotCanonical() external {
    feeAsset.mint(address(pool), 10_000e18);
    _replaceTheCanonicalRollup();

    vm.prank(makeAddr("anyone"));
    funder.renounce();

    assertEq(pool.spenders().length, 0);
    assertEq(pool.available(address(funder)), 0);
  }

  function test_renounce_returnsTheFeeAssetSentToTheFunderToThePool() external {
    feeAsset.mint(address(pool), 10_000e18);
    feeAsset.mint(address(funder), 2000e18);
    _replaceTheCanonicalRollup();

    funder.renounce();

    assertEq(feeAsset.balanceOf(address(funder)), 0);
    assertEq(feeAsset.balanceOf(address(pool)), 12_000e18);
  }

  function test_renounce_revertsWhileTheRollupIsCanonical() external {
    vm.expectRevert(Errors.FPCFunder__RollupStillCanonical.selector);
    funder.renounce();
    assertEq(pool.spenders().length, 1);
  }

  function _appendSpender(uint192 _amountPerPeriod) internal {
    pool.append(
      IFeePool.SpenderConfig({
        spender: address(funder),
        idleTimeout: 90 days,
        reserve: 0,
        activeUntil: type(uint64).max,
        amountPerPeriod: _amountPerPeriod,
        period: 1 days
      }),
      0
    );
  }

  function _renounceTheFunder() internal {
    vm.prank(address(funder));
    pool.renounce();
  }

  function _replaceTheCanonicalRollup() internal {
    registry.setCanonicalRollup(IHaveVersion(makeAddr("newRollup")));
  }
}
