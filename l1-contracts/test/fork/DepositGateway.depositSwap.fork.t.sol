// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositGateway} from "@periphery/DepositGateway.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {Errors} from "@periphery/Errors.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";

contract ZeroDepositSubsidyManager {
  function depositSubsidy(address, IERC20, uint256) external pure returns (uint256) {
    return 0;
  }

  function release(IERC20, uint256, address) external {}
}

contract DepositGatewayDepositSwapForkTest is MainnetForkFixture {
  IERC20 internal constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
  IERC20 internal constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
  IERC20 internal constant USDT = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);
  bytes32 internal constant RECIPIENT = keccak256("recipient");
  address internal relayer = address(0xBEEF);
  OxidePortal internal daiPortal;
  DepositGateway internal daiGateway;
  DepositFeeStore internal feeStore;
  ZeroDepositSubsidyManager internal subsidyManager;

  function setUp() public override {
    _selectMainnetFork();
    super.setUp();
    daiPortal = new OxidePortal(
      OWNER,
      OxidePortal.FpcFunding({funder: FPC_FUNDER, cut: 0}),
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
    vm.prank(OWNER);
    daiPortal.initialize(L2_PORTAL);
    daiGateway = new DepositGateway(IOxidePortal(address(daiPortal)), address(accountRegistry));
    feeStore = new DepositFeeStore();
    subsidyManager = new ZeroDepositSubsidyManager();
  }

  function testUsdcSwapCreditsDaiMinusFee() external {
    DepositSIPA sipa = _sipa();
    uint256 amount = 2500e6;
    deal(address(USDC), address(sipa), amount);
    sipa.sweep(address(USDC), relayer, address(subsidyManager), abi.encode(RECIPIENT), "");
    uint256 fee = feeStore.depositFee(DAI);
    assertGt(DAI.balanceOf(address(daiPortal)) + fee, 2450e18);
    assertLt(DAI.balanceOf(address(daiPortal)) + fee, 2550e18);
    assertEq(DAI.balanceOf(relayer), fee);
  }

  function testDonationDoesNotIncreaseSwapCredit() external {
    DepositSIPA sipa = _sipa();
    uint256 donation = 1000e18;
    deal(address(DAI), address(daiGateway), donation);
    deal(address(USDT), address(sipa), 2500e6);
    sipa.sweep(address(USDT), relayer, address(subsidyManager), abi.encode(RECIPIENT), "");
    assertEq(DAI.balanceOf(address(daiGateway)), donation);
  }

  /// @dev A sandwich (or a depeg) that prices the deposit below the min-out reverts the sweep instead of crediting a
  ///      shaved amount: here an attacker drains the 3pool's DAI side first. A cap-size deposit at the normal price
  ///      is unaffected (see `testUsdcSwapCreditsDaiMinusFee`).
  function testSwapOutputBelowMinOutReverts() external {
    address attacker = makeAddr("attacker");
    uint256 frontRun = 60_000_000e6;
    deal(address(USDC), attacker, frontRun);
    vm.startPrank(attacker);
    USDC.approve(address(daiGateway.THREE_POOL()), frontRun);
    daiGateway.THREE_POOL().exchange(1, 0, frontRun, 0);
    vm.stopPrank();
    // The manipulated pool now pays less than 99 DAI per 100 USDC.
    assertLt(DAI.balanceOf(attacker), (frontRun * 1e12 * 9900) / 10_000);

    DepositSIPA sipa = _sipa();
    deal(address(USDC), address(sipa), 2500e6);
    vm.expectRevert("Exchange resulted in fewer coins than expected");
    sipa.sweep(address(USDC), relayer, address(subsidyManager), abi.encode(RECIPIENT), "");
  }

  function testNonDaiPortalRejectsUsdcWithoutMovingTokens() external {
    DepositSIPA sipa = DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(abi.encode(RECIPIENT)),
        address(0xD00D),
        ROLLUP_VERSION,
        address(gateway),
        address(feeStore),
        true
      )
    );
    uint256 amount = 100e6;
    uint256 donation = 7 ether;
    deal(address(USDC), address(sipa), amount);
    underlying.mint(address(gateway), donation);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__NoPortalForToken.selector, address(USDC)));
    sipa.sweep(address(USDC), relayer, address(depositSubsidyManager), abi.encode(RECIPIENT), "");
    assertEq(USDC.balanceOf(address(sipa)), amount);
    assertEq(USDC.balanceOf(address(gateway)), 0);
    assertEq(underlying.balanceOf(address(gateway)), donation);
    assertEq(underlying.balanceOf(address(portal)), portalBefore);
  }

  function _sipa() internal returns (DepositSIPA) {
    bytes memory intent = abi.encode(RECIPIENT);
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(intent),
        address(0xCAFE),
        ROLLUP_VERSION,
        address(daiGateway),
        address(feeStore),
        true
      )
    );
  }
}
