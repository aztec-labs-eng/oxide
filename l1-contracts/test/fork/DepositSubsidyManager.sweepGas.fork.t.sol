// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {Pool, BOLD, USDC, USDT} from "@periphery/Pool.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPA} from "@periphery/SIPA.sol";
import {ISanctionsList} from "@periphery/interfaces/ISanctionsList.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {FundingProofFixture} from "@test/fixtures/FundingProofFixture.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";

/// @notice Measures `DepositSubsidyManager.SWEEP_GAS_USDC` / `SWEEP_GAS_USDT` — the cheapest achievable
///         swap-inclusive SIPA sweep — and guards them against drift.
///
///         Matching how `CHEAPEST_SIPA_SWEEP_GAS` is priced: SIPA contract already deployed, batched sweeps so the
///         intrinsic tx gas amortizes away and every slot is warm. Each route runs a warm-up sweep, then re-funded
///         re-sweeps of the same resweepable SIPA contract.
///
///         A swap-route sweep is a direct BOLD sweep plus the Curve swap. This harness runs against mocks (MockInbox
///         insert, mock rollup reads), so the sweeps it measures don't cost what real ones do — the real base cost is
///         `CHEAPEST_SIPA_SWEEP_GAS`, measured e2e against the real portal. Only the same-harness difference is
///         trusted: `swap route - direct route` cancels the mock overhead (identical in both routes) and leaves the
///         pure swap gas, which is grafted onto the real base:
///         `constant = CHEAPEST_SIPA_SWEEP_GAS + (swap route - direct route)`.
contract DepositSubsidyManagerSweepGasForkTest is MainnetForkFixture {
  /// @dev Mainnet Chainlink ETH/USD proxy; fresh (< `MAX_PRICE_AGE`) at `FORK_BLOCK`, so the measured sweeps quote
  ///      through the production feed.
  AggregatorV3Interface internal constant ETH_USD_FEED =
    AggregatorV3Interface(0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419);

  /// @dev Mainnet Chainalysis sanctions oracle, so each measured sweep carries the production screening call.
  ISanctionsList internal constant SANCTIONS_LIST = ISanctionsList(0x40C57923924B5c5c5455c48D93317139ADDaC8fb);

  /// @dev Mirrors of the internal constants under measurement (keep in sync with `DepositSubsidyManager`).
  uint256 internal constant SWEEP_GAS_USDC = 310_000;
  uint256 internal constant SWEEP_GAS_USDT = 358_000;

  uint256 internal constant AMOUNT_6DEC = 2500e6;
  uint256 internal constant AMOUNT_18DEC = 2500e18;

  address internal relayer = makeAddr("relayer");

  OxidePortal internal boldPortal;
  DepositSubsidyManager internal sm;
  DepositFeeStore internal feeStore;
  SIPA internal sipa;

  /// @dev Block number claimed by the next synthetic funding proof; counts down from just below the fork head so
  ///      every proof stays inside the BLOCKHASH window.
  uint256 internal nextProofBlock;

  function setUp() public override {
    _selectMainnetFork();
    super.setUp();
    nextProofBlock = block.number - 1;

    boldPortal = new OxidePortal(
      OWNER,
      address(pool),
      certManager,
      nitroValidator,
      BOLD,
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
    pool.registerPortal(ITippedPortal(address(boldPortal)));
    boldPortal.initialize(L2_PORTAL);
    vm.stopPrank();

    feeStore = new DepositFeeStore();
    uint128 fee = uint128(feeStore.depositFee(BOLD));

    sm = new DepositSubsidyManager(OWNER, address(boldPortal), ETH_USD_FEED);
    vm.prank(OWNER);
    sm.setDepositConfig(fee, type(uint128).max, fee);
    deal(address(BOLD), address(sm), 10_000e18);

    // High basefee so every quote clears the fee and the subsidy `release` leg is part of each measured sweep.
    vm.fee(50 gwei);

    sipa = SIPA(
      Clones.cloneWithImmutableArgs(
        address(new SIPA()),
        abi.encode(
          SIPA.Args({
            recipientCommitment: keccak256("recipient"),
            recoveryAddress: makeAddr("recovery"),
            rollupVersion: ROLLUP_VERSION,
            depositPool: IDepositPool(address(pool)),
            depositFeeStore: address(feeStore),
            sanctionsList: SANCTIONS_LIST,
            resweepable: true
          })
        )
      )
    );
    // Fund in setUp (a separate tx) so the SIPA balance slots' EIP-2200 original values are non-zero in the test
    // tx, as they are for a farmer whose SIPAs were funded before the batch.
    deal(address(BOLD), address(sipa), AMOUNT_18DEC);
    deal(address(USDC), address(sipa), AMOUNT_6DEC);
    deal(address(USDT), address(sipa), AMOUNT_6DEC);
  }

  function test_MeasureSwapSweepGas() external {
    uint256 direct = _steadySweepNet(BOLD, AMOUNT_18DEC, "direct BOLD");
    uint256 viaUsdc = _steadySweepNet(USDC, AMOUNT_6DEC, "via USDC");
    uint256 viaUsdt = _steadySweepNet(USDT, AMOUNT_6DEC, "via USDT");

    assertLt(direct, viaUsdc, "USDC route must carry swap gas over direct");
    assertLt(viaUsdc, viaUsdt, "USDT route must carry the extra 3pool hop");

    uint256 measuredUsdc = OxideConstants.CHEAPEST_SIPA_SWEEP_GAS + viaUsdc - direct;
    uint256 measuredUsdt = OxideConstants.CHEAPEST_SIPA_SWEEP_GAS + viaUsdt - direct;
    console2.log("measured SWEEP_GAS_USDC", measuredUsdc);
    console2.log("measured SWEEP_GAS_USDT", measuredUsdt);

    // Drift guard, same shape as the e2e `CHEAPEST_SIPA_SWEEP_GAS` check: the constant must not exceed the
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
    uint256 smBefore = BOLD.balanceOf(address(sm));
    _sweepNet(_token, _amount);
    require(BOLD.balanceOf(address(sm)) < smBefore, "subsidy leg did not fire");

    uint256 a = _sweepNet(_token, _amount);
    uint256 b = _sweepNet(_token, _amount);
    console2.log(_label, a, b);
    assertApproxEqAbs(a, b, 2500, "re-sweep gas not steady");
    return a < b ? a : b;
  }

  function _sweepNet(IERC20 _token, uint256 _amount) internal returns (uint256) {
    deal(address(_token), address(sipa), _amount);
    // Fresh block number per sweep so every synthetic funding proof carries an unused funding id.
    sipa.sweep(
      address(_token),
      relayer,
      address(sm),
      FundingProofFixture.register(nextProofBlock--, address(_token), makeAddr("funder"), address(sipa), _amount)
    );
    Vm.Gas memory g = vm.lastCallGas();
    return uint256(int256(uint256(g.gasTotalUsed)) - int256(g.gasRefunded));
  }
}
