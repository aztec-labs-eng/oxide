// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {Pool} from "@periphery/Pool.sol";
import {DepositGateway} from "@periphery/DepositGateway.sol";
import {Curve3PoolSwapAdapter} from "@periphery/Curve3PoolSwapAdapter.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IDepositSwapAdapter} from "@periphery/interfaces/IDepositSwapAdapter.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {DAI, USDC, USDT} from "@periphery/DepositTokens.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";

/// @notice Measures `DepositSubsidyManager.SWEEP_GAS_USDC` / `SWEEP_GAS_USDT` — the cheapest achievable
///         swap-inclusive SIPA sweep — and guards them against drift.
///
///         Each route runs a warm-up sweep, then re-funded sweeps of one resweepable SIPA.
///
///         A swap-route sweep is a direct DAI sweep plus the 3pool swap. This harness runs against mocks (MockInbox
///         insert, mock rollup reads), so the sweeps it measures don't cost what real ones do — the real base cost is
///         `CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS`, measured against the direct Portal path. Only the route difference is
///         trusted: `swap route - direct route` cancels the mock overhead (identical in both routes) and leaves the
///         pure swap gas, which is grafted onto the real base:
///         `constant = CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS + (swap route - direct route)`.
contract DepositSubsidyManagerSweepGasForkTest is MainnetForkFixture {
  /// @dev Mainnet Chainlink ETH/USD proxy; fresh (< `MAX_PRICE_AGE`) at `FORK_BLOCK`, so the measured sweeps quote
  ///      through the production feed.
  AggregatorV3Interface internal constant ETH_USD_FEED =
    AggregatorV3Interface(0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419);

  /// @dev Mirrors of the internal constants under measurement (keep in sync with `DepositSubsidyManager`).
  uint256 internal constant SWEEP_GAS_USDC = 210_000;
  uint256 internal constant SWEEP_GAS_USDT = 210_000;

  uint256 internal constant AMOUNT_6DEC = 2500e6;
  uint256 internal constant AMOUNT_18DEC = 2500e18;
  ICurve3Pool internal constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  address internal relayer = makeAddr("relayer");

  OxidePortal internal daiPortal;
  DepositSubsidyManager internal sm;
  DepositFeeStore internal feeStore;
  DepositSIPA internal sipa;

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(keccak256("recipient"));
  }

  function setUp() public override {
    _selectMainnetFork();
    super.setUp();

    pool = new Pool(IRollup(address(rollup)), DAI, OWNER);
    daiPortal = new OxidePortal(
      OWNER,
      address(pool),
      OxidePortal.FpcFunding({funder: FPC_FUNDER, cut: fpcFundingCut}),
      certManager,
      nitroValidator,
      DAI,
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposit: IVerifier(address(frozenDepositRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      }),
      RATE,
      GLOBAL_LIMIT
    );
    vm.startPrank(OWNER);
    pool.bindPortal(ITippedPortal(address(daiPortal)));
    daiPortal.initialize(L2_PORTAL);
    vm.stopPrank();
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](2);
    adapters[0] = new Curve3PoolSwapAdapter(USDC, DAI, THREE_POOL, 1, 0);
    adapters[1] = new Curve3PoolSwapAdapter(USDT, DAI, THREE_POOL, 2, 0);
    depositGateway = new DepositGateway(daiPortal, address(accountRegistry), adapters);

    feeStore = new DepositFeeStore();

    // High basefee so every quote clears the fee and the subsidy `release` leg is part of each measured sweep.
    vm.fee(50 gwei);

    sipa = DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(_depositIntent()),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(depositGateway),
        address(feeStore),
        true
      )
    );
    // Fund in setUp (a separate tx) so the SIPA balance slots' EIP-2200 original values are non-zero in the test
    // tx, as they are for a farmer whose SIPAs were funded before the batch.
    deal(address(DAI), address(sipa), AMOUNT_18DEC);
    deal(address(USDC), address(sipa), AMOUNT_6DEC);
    deal(address(USDT), address(sipa), AMOUNT_6DEC);
  }

  function test_MeasureSwapSweepGas() external {
    uint256 direct = _steadySweepNet(DAI, AMOUNT_18DEC, "direct DAI");
    uint256 viaUsdc = _steadySweepNet(USDC, AMOUNT_6DEC, "via USDC");
    uint256 viaUsdt = _steadySweepNet(USDT, AMOUNT_6DEC, "via USDT");

    // Both stables take the same single 3pool hop, so no USDC-vs-USDT ordering holds; only direct-vs-swap does.
    assertLt(direct, viaUsdc, "USDC route must carry swap gas over direct");
    assertLt(direct, viaUsdt, "USDT route must carry swap gas over direct");

    uint256 measuredUsdc = OxideConstants.CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS + viaUsdc - direct;
    uint256 measuredUsdt = OxideConstants.CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS + viaUsdt - direct;
    console2.log("measured SWEEP_GAS_USDC", measuredUsdc);
    console2.log("measured SWEEP_GAS_USDT", measuredUsdt);

    // The constant must not exceed the
    // measurement (overpricing funds a self-sweep farm) and must sit within 6% of it (underpricing starves honest
    // relayers). Below -> lower the constant; above -> raise it.
    assertLe(SWEEP_GAS_USDC, measuredUsdc, "SWEEP_GAS_USDC overpriced");
    assertGe(SWEEP_GAS_USDC, (measuredUsdc * 94) / 100, "SWEEP_GAS_USDC underpriced");
    assertLe(SWEEP_GAS_USDT, measuredUsdt, "SWEEP_GAS_USDT overpriced");
    assertGe(SWEEP_GAS_USDT, (measuredUsdt * 94) / 100, "SWEEP_GAS_USDT underpriced");
  }

  /// @dev Warm-up sweep, then two re-funded re-sweeps; returns the cheaper of the two once they agree. Re-funding
  ///      `deal`s the setUp amount back so each measured sweep clears the balance slot to its tx-start original,
  ///      reproducing the batched farmer's refund pattern.
  function _steadySweepNet(IERC20 _token, uint256 _amount, string memory _label) internal returns (uint256) {
    _sweepNet(_token, _amount);

    uint256 a = _sweepNet(_token, _amount);
    uint256 b = _sweepNet(_token, _amount);
    console2.log(_label, a, b);
    assertApproxEqAbs(a, b, 2500, "re-sweep gas not steady");
    return a < b ? a : b;
  }

  function _sweepNet(IERC20 _token, uint256 _amount) internal returns (uint256) {
    sm = new DepositSubsidyManager(OWNER, depositGateway, ETH_USD_FEED);
    uint128 fee = uint128(feeStore.depositFee(DAI));
    vm.prank(OWNER);
    sm.setDepositConfig(fee, type(uint128).max, fee);
    deal(address(DAI), address(sm), 10_000e18);
    uint256 smBefore = DAI.balanceOf(address(sm));
    deal(address(_token), address(sipa), _amount);
    sipa.sweep(address(_token), relayer, address(sm), _depositIntent(), "");
    Vm.Gas memory g = vm.lastCallGas();
    require(DAI.balanceOf(address(sm)) < smBefore, "subsidy leg did not fire");
    return uint256(int256(uint256(g.gasTotalUsed)) - int256(g.gasRefunded));
  }
}
