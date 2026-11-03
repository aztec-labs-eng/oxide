// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {DAI} from "@periphery/ThreePoolLib.sol";
import {IDaiUsds} from "@periphery/interfaces/IDaiUsds.sol";
import {PositionEscrow} from "@periphery/experiments/position/PositionEscrow.sol";
import {PositionEscrowFactory} from "@periphery/experiments/position/PositionEscrowFactory.sol";
import {Conversion, Direction, PositionRoute} from "@periphery/experiments/position/PositionTypes.sol";
import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {PositionHelpers} from "@test/periphery/experiments/position/PositionTestBase.sol";

struct MarketParams {
  address loanToken;
  address collateralToken;
  address oracle;
  address irm;
  uint256 lltv;
}

interface IMorpho {
  function createMarket(MarketParams memory _marketParams) external;

  function supplyCollateral(MarketParams memory _marketParams, uint256 _assets, address _onBehalf, bytes memory _data)
    external;

  function borrow(
    MarketParams memory _marketParams,
    uint256 _assets,
    uint256 _shares,
    address _onBehalf,
    address _receiver
  ) external returns (uint256, uint256);

  function repay(
    MarketParams memory _marketParams,
    uint256 _assets,
    uint256 _shares,
    address _onBehalf,
    bytes memory _data
  ) external returns (uint256, uint256);

  function accrueInterest(MarketParams memory _marketParams) external;

  function market(bytes32 _id)
    external
    view
    returns (
      uint128 totalSupplyAssets,
      uint128 totalSupplyShares,
      uint128 totalBorrowAssets,
      uint128 totalBorrowShares,
      uint128 lastUpdate,
      uint128 fee
    );

  function position(bytes32 _id, address _user)
    external
    view
    returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral);
}

interface IMetaMorphoFactory {
  function createMetaMorpho(
    address _initialOwner,
    uint256 _initialTimelock,
    address _asset,
    string memory _name,
    string memory _symbol,
    bytes32 _salt
  ) external returns (address);
}

interface IMetaMorpho is IERC4626 {
  function submitCap(MarketParams memory _marketParams, uint256 _newSupplyCap) external;

  function acceptCap(MarketParams memory _marketParams) external;

  function setSupplyQueue(bytes32[] calldata _newSupplyQueue) external;
}

contract FixedPriceOracle {
  function price() external pure returns (uint256) {
    return 1e36;
  }
}

contract PositionVaultForkTest is MainnetForkFixture, PositionHelpers {
  using SafeERC20 for IERC20;

  IDaiUsds internal constant DAI_USDS = IDaiUsds(0x3225737a9Bbb6473CB4a45b7244ACa2BeFdB276A);
  IERC20 internal constant USDS = IERC20(0xdC035D45d973E3EC169d2276DDab16f1e407384F);
  IERC4626 internal constant SUSDS = IERC4626(0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD);

  IMorpho internal constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
  IMetaMorphoFactory internal constant META_MORPHO_FACTORY =
    IMetaMorphoFactory(0x1897A8997241C1cD4bD0698647e4EB7213535c24);
  address internal constant ADAPTIVE_CURVE_IRM = 0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC;
  uint256 internal constant LLTV = 0.86e18;
  bytes4 internal constant NOT_ENOUGH_LIQUIDITY = bytes4(keccak256("NotEnoughLiquidity()"));

  uint256 internal constant RELEASE_TIP = 1e18;
  uint256 internal constant ESCROW_TIP = 2e18;
  uint256 internal constant AMOUNT = 1000e18;

  bytes32 internal constant RECIPIENT_COMMITMENT = keccak256("position-fork-recipient");
  address internal constant RELAYER = address(0xCAFE);
  address internal constant BORROWER = address(0xB0770);

  bool internal live;

  OxidePortal internal daiPortal;
  PlainWithdrawalExecutor internal daiExecutor;

  OxidePortal internal sUsdsPortal;
  PlainWithdrawalExecutor internal sUsdsExecutor;
  PositionEscrowFactory internal sUsdsFactory;

  MarketParams internal marketParams;
  IMetaMorpho internal morphoVault;
  OxidePortal internal morphoPortal;
  PlainWithdrawalExecutor internal morphoExecutor;
  PositionEscrowFactory internal morphoFactory;

  function setUp() public override(OxidePortalBase) {
    string memory rpc = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
    if (bytes(rpc).length == 0) {
      console2.log("MAINNET_FORK_RPC_URL is not set, so the position fork test is skipped.");
      console2.log("The checked-in allocs fixture does not hold sUSDS or Morpho.");
      return;
    }
    live = true;

    vm.createSelectFork(rpc, FORK_BLOCK);
    super.setUp();

    _registerSigner();
    daiPortal = _newPositionPortal(address(DAI), L2_TOKEN);
    daiExecutor = new PlainWithdrawalExecutor(address(daiPortal), 0, address(0), OWNER, ethUsdFeed);

    sUsdsPortal = _newPositionPortal(address(SUSDS), bytes32(uint256(0x5005D5)));
    sUsdsExecutor = new PlainWithdrawalExecutor(address(sUsdsPortal), 0, address(0), OWNER, ethUsdFeed);
    sUsdsFactory = new PositionEscrowFactory(
      PositionRoute({mainAsset: DAI, vault: SUSDS, conversion: Conversion.DaiUsds, converter: address(DAI_USDS)}),
      daiPortal,
      sUsdsPortal
    );

    morphoVault = _newMorphoVault();
    morphoPortal = _newPositionPortal(address(morphoVault), bytes32(uint256(0x3020F0)));
    morphoExecutor = new PlainWithdrawalExecutor(address(morphoPortal), 0, address(0), OWNER, ethUsdFeed);
    morphoFactory = new PositionEscrowFactory(
      PositionRoute({mainAsset: DAI, vault: morphoVault, conversion: Conversion.None, converter: address(0)}),
      daiPortal,
      morphoPortal
    );
  }

  function test_GivenMainnet_ThenTheVaultAddressesAreWhatWeExpect() external {
    _requireFork();
    assertEq(IERC20Metadata(address(SUSDS)).symbol(), "sUSDS", "the susds address is wrong");
    assertEq(SUSDS.asset(), address(USDS), "susds does not hold usds");
    assertEq(DAI_USDS.dai(), address(DAI), "the converter does not hold dai");
    assertEq(DAI_USDS.usds(), address(USDS), "the converter does not hold usds");
    assertEq(morphoVault.asset(), address(DAI), "the morpho vault does not hold dai");
  }

  function test_GivenSUsds_WhenAMoveInAndAMoveOutLand_ThenTheFundsGoThereAndBack() external {
    _requireFork();
    PositionEscrow.Args memory inArgs = _args(Direction.In);
    address inEscrow = sUsdsFactory.predictEscrowAddress(inArgs);
    _releaseDai(inEscrow, AMOUNT);

    uint256 deposited = AMOUNT - RELEASE_TIP - ESCROW_TIP;
    uint256 expectedShares = SUSDS.previewDeposit(deposited);
    vm.prank(RELAYER);
    uint256 before = gasleft();
    sUsdsFactory.deployAndExecute(inArgs);
    console2.log("fork: sUSDS move in, deploy and DAI to sUSDS deposit, gas:", before - gasleft());

    assertEq(SUSDS.balanceOf(address(sUsdsPortal)), expectedShares, "the sUSDS portal escrows the shares");
    assertEq(DAI.balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP);
    assertEq(DAI.balanceOf(inEscrow), 0);
    assertEq(USDS.balanceOf(inEscrow), 0);

    PositionEscrow.Args memory outArgs = _args(Direction.Out);
    address outEscrow = sUsdsFactory.predictEscrowAddress(outArgs);
    _releaseShares(sUsdsPortal, sUsdsExecutor, outEscrow, expectedShares);

    uint256 redeemed = expectedShares - RELEASE_TIP - ESCROW_TIP;
    uint256 expectedDai = SUSDS.previewRedeem(redeemed);
    uint256 portalBefore = DAI.balanceOf(address(daiPortal));
    vm.prank(RELAYER);
    before = gasleft();
    sUsdsFactory.deployAndExecute(outArgs);
    console2.log("fork: sUSDS move out, deploy, redeem and USDS to DAI, gas:", before - gasleft());

    assertEq(DAI.balanceOf(address(daiPortal)) - portalBefore, expectedDai, "the DAI portal escrows the dai");
    assertEq(IERC20(address(SUSDS)).balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP, "the out tips are paid in shares");
    assertEq(SUSDS.balanceOf(outEscrow), 0);
    assertEq(USDS.balanceOf(outEscrow), 0);
    assertEq(DAI.balanceOf(outEscrow), 0);
  }

  function test_GivenAMorphoVault_WhenAMoveInAndAMoveOutLand_ThenTheFundsGoThereAndBack() external {
    _requireFork();
    PositionEscrow.Args memory inArgs = _args(Direction.In);
    address inEscrow = morphoFactory.predictEscrowAddress(inArgs);
    _releaseDai(inEscrow, AMOUNT);

    uint256 expectedShares = morphoVault.previewDeposit(AMOUNT - RELEASE_TIP - ESCROW_TIP);
    vm.prank(RELAYER);
    uint256 before = gasleft();
    morphoFactory.deployAndExecute(inArgs);
    console2.log("fork: Morpho vault move in, deploy and DAI deposit, gas:", before - gasleft());

    assertEq(morphoVault.balanceOf(address(morphoPortal)), expectedShares, "the vault portal escrows the shares");
    assertEq(DAI.balanceOf(inEscrow), 0);

    PositionEscrow.Args memory outArgs = _args(Direction.Out);
    address outEscrow = morphoFactory.predictEscrowAddress(outArgs);
    _releaseShares(morphoPortal, morphoExecutor, outEscrow, expectedShares);

    uint256 expectedDai = morphoVault.previewRedeem(expectedShares - RELEASE_TIP - ESCROW_TIP);
    uint256 portalBefore = DAI.balanceOf(address(daiPortal));
    vm.prank(RELAYER);
    before = gasleft();
    morphoFactory.deployAndExecute(outArgs);
    console2.log("fork: Morpho vault move out, deploy and redeem, gas:", before - gasleft());

    assertEq(DAI.balanceOf(address(daiPortal)) - portalBefore, expectedDai, "the DAI portal escrows the dai");
    assertEq(morphoVault.balanceOf(outEscrow), 0);
    assertEq(DAI.balanceOf(outEscrow), 0);
  }

  function test_GivenAMorphoVaultWithNoLiquidity_WhenAMoveOutRuns_ThenItWaitsAndCompletesWhenLiquidityReturns()
    external
  {
    _requireFork();
    uint256 shares = _morphoShares(address(morphoPortal), AMOUNT);
    PositionEscrow.Args memory outArgs = _args(Direction.Out);
    address outEscrow = morphoFactory.predictEscrowAddress(outArgs);
    _releaseShares(morphoPortal, morphoExecutor, outEscrow, shares);
    uint256 redeemed = shares - RELEASE_TIP - ESCROW_TIP;

    uint256 borrowed = _borrowAllLiquidity();
    assertGt(borrowed, 0);
    assertEq(morphoVault.maxRedeem(outEscrow), 0, "the vault has no liquidity");

    vm.expectRevert(NOT_ENOUGH_LIQUIDITY);
    vm.prank(RELAYER);
    morphoFactory.deployAndExecute(outArgs);
    assertEq(morphoVault.balanceOf(outEscrow), shares - RELEASE_TIP, "the shares wait in the escrow");

    vm.warp(block.timestamp + 1 days);
    _repayAll();
    assertGe(morphoVault.maxRedeem(outEscrow), redeemed, "the liquidity is back");

    uint256 expectedDai = morphoVault.previewRedeem(redeemed);
    uint256 portalBefore = DAI.balanceOf(address(daiPortal));
    vm.prank(RELAYER);
    morphoFactory.deployAndExecute(outArgs);

    assertEq(DAI.balanceOf(address(daiPortal)) - portalBefore, expectedDai, "the retry completes the move out");
    assertGt(expectedDai, AMOUNT - RELEASE_TIP - ESCROW_TIP, "the wait earned the borrow interest");
    assertEq(morphoVault.balanceOf(outEscrow), 0);
    assertEq(morphoVault.balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP);
  }

  function _requireFork() internal {
    if (!live) {
      vm.skip(true, "MAINNET_FORK_RPC_URL is not set");
    }
  }

  function _args(Direction _direction) internal pure returns (PositionEscrow.Args memory) {
    return PositionEscrow.Args({
      direction: _direction,
      recipientCommitment: RECIPIENT_COMMITMENT,
      recoveryCommitment: RecoveryCommitmentLib.deriveRecoveryCommitment(
        keccak256("position-fork-salt"), address(0xA11CE)
      ),
      relayerTip: ESCROW_TIP,
      nonce: keccak256("position-fork-nonce")
    });
  }

  function _releaseDai(address _escrow, uint256 _amount) internal {
    deal(address(DAI), address(daiPortal), DAI.balanceOf(address(daiPortal)) + _amount);
    vm.prank(RELAYER);
    daiPortal.withdraw(
      _positionWithdrawArgs(
        daiPortal, address(daiExecutor), _amount, abi.encode(_escrow, RELEASE_TIP), abi.encodePacked(RELAYER)
      )
    );
  }

  function _releaseShares(OxidePortal _portal, PlainWithdrawalExecutor _executor, address _escrow, uint256 _shares)
    internal
  {
    vm.prank(RELAYER);
    _portal.withdraw(
      _positionWithdrawArgs(
        _portal, address(_executor), _shares, abi.encode(_escrow, RELEASE_TIP), abi.encodePacked(RELAYER)
      )
    );
  }

  function _newMorphoVault() internal returns (IMetaMorpho vault) {
    TestERC20 collateral = new TestERC20("Position Fork Collateral", "PFC", address(this));
    marketParams = MarketParams({
      loanToken: address(DAI),
      collateralToken: address(collateral),
      oracle: address(new FixedPriceOracle()),
      irm: ADAPTIVE_CURVE_IRM,
      lltv: LLTV
    });
    MORPHO.createMarket(marketParams);

    vault = IMetaMorpho(
      META_MORPHO_FACTORY.createMetaMorpho(
        address(this), 0, address(DAI), "Position Fork DAI", "pfDAI", keccak256("position-fork-vault")
      )
    );
    vault.submitCap(marketParams, type(uint184).max);
    vault.acceptCap(marketParams);
    bytes32[] memory queue = new bytes32[](1);
    queue[0] = _marketId();
    vault.setSupplyQueue(queue);
  }

  function _morphoShares(address _to, uint256 _assets) internal returns (uint256 shares) {
    address buyer = makeAddr("shareBuyer");
    deal(address(DAI), buyer, _assets);
    vm.startPrank(buyer);
    DAI.forceApprove(address(morphoVault), _assets);
    shares = morphoVault.deposit(_assets, _to);
    vm.stopPrank();
  }

  function _borrowAllLiquidity() internal returns (uint256 borrowed) {
    MORPHO.accrueInterest(marketParams);
    (uint128 supplied,, uint128 borrowedBefore,,,) = MORPHO.market(_marketId());
    borrowed = supplied - borrowedBefore;
    TestERC20 collateral = TestERC20(marketParams.collateralToken);
    collateral.mint(BORROWER, 2 * borrowed);
    vm.startPrank(BORROWER);
    collateral.approve(address(MORPHO), 2 * borrowed);
    MORPHO.supplyCollateral(marketParams, 2 * borrowed, BORROWER, "");
    MORPHO.borrow(marketParams, borrowed, 0, BORROWER, BORROWER);
    vm.stopPrank();
  }

  function _repayAll() internal {
    MORPHO.accrueInterest(marketParams);
    (, uint128 borrowShares,) = MORPHO.position(_marketId(), BORROWER);
    (,, uint128 totalBorrowAssets,,,) = MORPHO.market(_marketId());
    deal(address(DAI), BORROWER, totalBorrowAssets + 1e18);
    vm.startPrank(BORROWER);
    DAI.forceApprove(address(MORPHO), type(uint256).max);
    MORPHO.repay(marketParams, 0, borrowShares, BORROWER, "");
    vm.stopPrank();
  }

  function _marketId() internal view returns (bytes32) {
    return keccak256(abi.encode(marketParams));
  }
}
