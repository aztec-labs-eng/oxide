// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {EscrowBase} from "@periphery/EscrowBase.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {PositionEscrow} from "@periphery/experiments/position/PositionEscrow.sol";
import {PositionEscrowFactory} from "@periphery/experiments/position/PositionEscrowFactory.sol";
import {PositionErrors} from "@periphery/experiments/position/PositionErrors.sol";
import {Conversion, Direction, PositionRoute} from "@periphery/experiments/position/PositionTypes.sol";
import {MockDaiUsds} from "@test/mocks/MockDaiUsds.sol";
import {PositionHelpers} from "@test/periphery/experiments/position/PositionTestBase.sol";
import {MockERC4626Vault} from "@test/periphery/experiments/position/mocks/MockERC4626Vault.sol";
import {RoundingDownVault} from "@test/periphery/experiments/position/mocks/RoundingDownVault.sol";

interface IERC4626Errors {
  error ERC4626ExceededMaxRedeem(address owner, uint256 shares, uint256 max);
}

contract PositionEscrowTest is PositionHelpers {
  bytes32 internal constant RECIPIENT_COMMITMENT = keccak256("position-recipient-commitment");
  bytes32 internal constant RECOVERY_SALT = keccak256("position-recovery-salt");
  bytes32 internal constant ESCROW_NONCE = keccak256("position-escrow-nonce");
  bytes32 internal constant REQUEST_NONCE = keccak256("position-request-nonce");
  uint256 internal constant ESCROW_TIP = 2e18;
  uint256 internal constant RELEASE_TIP = 1e18;
  uint256 internal constant OWNER_KEY = 0xB0B;
  address internal constant RELAYER = address(0xCAFE);

  TestERC20 internal dai;
  TestERC20 internal usds;
  MockDaiUsds internal converter;

  MockERC4626Vault internal daiVault;
  OxidePortal internal daiVaultPortal;
  PlainWithdrawalExecutor internal daiVaultExecutor;
  PositionEscrowFactory internal noneFactory;

  MockERC4626Vault internal usdsVault;
  OxidePortal internal usdsVaultPortal;
  PlainWithdrawalExecutor internal usdsVaultExecutor;
  PositionEscrowFactory internal daiUsdsFactory;

  address internal escrowOwner;
  address internal target = makeAddr("recoveryTarget");

  event EscrowExecuted(address indexed escrow, address tipRecipient);
  event PositionEscrowExecuted(
    Direction indexed direction, address indexed tipRecipient, uint256 amount, uint256 deposited
  );

  function setUp() public override {
    super.setUp();
    escrowOwner = vm.addr(OWNER_KEY);

    dai = underlying;
    usds = new TestERC20("USDS Stablecoin", "USDS", address(this));
    converter = new MockDaiUsds(dai, usds, address(this));
    dai.addMinter(address(converter));
    usds.addMinter(address(converter));

    _registerSigner();

    daiVault = new MockERC4626Vault(IERC20(address(dai)), address(this));
    daiVaultPortal = _newPositionPortal(address(daiVault), bytes32(uint256(0xDA1F)));
    daiVaultExecutor = new PlainWithdrawalExecutor(address(daiVaultPortal), 0, address(0), OWNER, ethUsdFeed);
    noneFactory = new PositionEscrowFactory(_route(daiVault, Conversion.None, address(0)), portal, daiVaultPortal);

    usdsVault = new MockERC4626Vault(IERC20(address(usds)), address(this));
    usdsVaultPortal = _newPositionPortal(address(usdsVault), bytes32(uint256(0x05D5F)));
    usdsVaultExecutor = new PlainWithdrawalExecutor(address(usdsVaultPortal), 0, address(0), OWNER, ethUsdFeed);
    daiUsdsFactory =
      new PositionEscrowFactory(_route(usdsVault, Conversion.DaiUsds, address(converter)), portal, usdsVaultPortal);
  }

  function test_GivenTheFactory_ThenItNamesTheImplementationAndItsWiring() external view {
    PositionEscrow implementation = PositionEscrow(daiUsdsFactory.IMPLEMENTATION());
    assertEq(implementation.FACTORY(), address(daiUsdsFactory));
    assertEq(address(implementation.MAIN_ASSET()), address(dai));
    assertEq(address(implementation.VAULT()), address(usdsVault));
    assertEq(address(implementation.VAULT_ASSET()), address(usds));
    assertEq(uint8(implementation.CONVERSION()), uint8(Conversion.DaiUsds));
    assertEq(implementation.CONVERTER(), address(converter));
    assertEq(address(implementation.MAIN_PORTAL()), address(portal));
    assertEq(address(implementation.POSITION_PORTAL()), address(usdsVaultPortal));

    assertEq(address(daiUsdsFactory.MAIN_ASSET()), address(dai));
    assertEq(address(daiUsdsFactory.VAULT()), address(usdsVault));
    assertEq(uint8(daiUsdsFactory.CONVERSION()), uint8(Conversion.DaiUsds));
    assertEq(address(daiUsdsFactory.MAIN_PORTAL()), address(portal));
    assertEq(address(daiUsdsFactory.POSITION_PORTAL()), address(usdsVaultPortal));
    assertEq(address(daiUsdsFactory.fundingAsset(Direction.In)), address(dai), "a move in is funded in main's asset");
    assertEq(address(daiUsdsFactory.fundingAsset(Direction.Out)), address(usdsVault), "a move out is funded in shares");
  }

  function test_GivenAZeroRoute_WhenTheFactoryIsBuilt_ThenReverts() external {
    PositionRoute memory route = _route(daiVault, Conversion.None, address(0));
    route.mainAsset = IERC20(address(0));
    vm.expectRevert(PositionErrors.PositionEscrow__ZeroRoute.selector);
    new PositionEscrowFactory(route, portal, daiVaultPortal);

    route = _route(daiVault, Conversion.None, address(0));
    route.vault = IERC4626(address(0));
    vm.expectRevert(PositionErrors.PositionEscrow__ZeroRoute.selector);
    new PositionEscrowFactory(route, portal, daiVaultPortal);
  }

  function test_GivenSwappedPortals_WhenTheFactoryIsBuilt_ThenReverts() external {
    vm.expectRevert(PositionErrors.PositionEscrow__MainPortalUnderlyingMismatch.selector);
    new PositionEscrowFactory(_route(daiVault, Conversion.None, address(0)), daiVaultPortal, portal);
  }

  function test_GivenThePortalOfAnotherVault_WhenTheFactoryIsBuilt_ThenReverts() external {
    vm.expectRevert(PositionErrors.PositionEscrow__PositionPortalUnderlyingMismatch.selector);
    new PositionEscrowFactory(_route(daiVault, Conversion.None, address(0)), portal, usdsVaultPortal);
  }

  function test_GivenNoConversion_WhenTheVaultHoldsAnotherAsset_ThenTheFactoryReverts() external {
    vm.expectRevert(PositionErrors.PositionEscrow__VaultAssetMismatch.selector);
    new PositionEscrowFactory(_route(usdsVault, Conversion.None, address(0)), portal, usdsVaultPortal);
  }

  function test_GivenNoConversion_WhenAConverterIsSet_ThenTheFactoryReverts() external {
    vm.expectRevert(PositionErrors.PositionEscrow__ConverterMismatch.selector);
    new PositionEscrowFactory(_route(daiVault, Conversion.None, address(converter)), portal, daiVaultPortal);
  }

  function test_GivenTheDaiUsdsConversion_WhenTheConverterDoesNotFit_ThenTheFactoryReverts() external {
    vm.expectRevert(PositionErrors.PositionEscrow__ConverterMismatch.selector);
    new PositionEscrowFactory(_route(usdsVault, Conversion.DaiUsds, address(0)), portal, usdsVaultPortal);

    MockDaiUsds otherDai = new MockDaiUsds(new TestERC20("Other", "ODAI", address(this)), usds, address(this));
    vm.expectRevert(PositionErrors.PositionEscrow__ConverterMismatch.selector);
    new PositionEscrowFactory(_route(usdsVault, Conversion.DaiUsds, address(otherDai)), portal, usdsVaultPortal);

    vm.expectRevert(PositionErrors.PositionEscrow__VaultAssetMismatch.selector);
    new PositionEscrowFactory(_route(daiVault, Conversion.DaiUsds, address(converter)), portal, daiVaultPortal);
  }

  function test_GivenAConversionOfALaterRelease_WhenTheFactoryIsBuilt_ThenReverts() external {
    vm.expectRevert(
      abi.encodeWithSelector(PositionErrors.PositionEscrow__UnsupportedConversion.selector, Conversion.Psm)
    );
    new PositionEscrowFactory(_route(usdsVault, Conversion.Psm, address(converter)), portal, usdsVaultPortal);

    vm.expectRevert(
      abi.encodeWithSelector(PositionErrors.PositionEscrow__UnsupportedConversion.selector, Conversion.UniswapV3)
    );
    new PositionEscrowFactory(_route(usdsVault, Conversion.UniswapV3, address(converter)), portal, usdsVaultPortal);
  }

  function test_GivenAMoveInWithoutConversion_WhenTheReleaseAndTheRunLand_ThenThePositionPortalEscrowsTheShares()
    external
  {
    _raiseSharePrice(daiVault, dai, 1.25e18);
    PositionEscrow.Args memory args = _args(Direction.In);
    address escrow = noneFactory.predictEscrowAddress(args);
    uint256 amount = 100e18;
    _releaseMain(escrow, amount);

    uint256 escrowed = amount - RELEASE_TIP;
    assertEq(dai.balanceOf(escrow), escrowed, "the release pays the escrow in main's asset");
    assertEq(escrow.code.length, 0, "the escrow is not deployed yet");

    uint256 expectedShares = daiVault.previewDeposit(escrowed - ESCROW_TIP);
    vm.expectEmit(true, false, false, false, address(daiVaultPortal));
    emit Deposit(RECIPIENT_COMMITMENT, expectedShares, bytes32(0), 0);
    vm.expectEmit(true, true, false, true, escrow);
    emit PositionEscrowExecuted(Direction.In, RELAYER, escrowed - ESCROW_TIP, expectedShares);
    vm.expectEmit(true, false, false, true, address(noneFactory));
    emit EscrowExecuted(escrow, RELAYER);
    vm.prank(RELAYER);
    assertEq(noneFactory.deployAndExecute(args), escrow);

    assertEq(daiVault.balanceOf(address(daiVaultPortal)), expectedShares, "the position portal escrows the shares");
    assertEq(dai.balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP, "the relayer gets both tips in main's asset");
    assertEq(dai.balanceOf(escrow), 0, "the run empties the escrow");
    assertEq(daiVault.balanceOf(escrow), 0);
  }

  function test_GivenAMoveInThroughDaiUsds_WhenTheReleaseAndTheRunLand_ThenThePositionPortalEscrowsTheShares()
    external
  {
    _raiseSharePrice(usdsVault, usds, 1.1e18);
    PositionEscrow.Args memory args = _args(Direction.In);
    address escrow = daiUsdsFactory.predictEscrowAddress(args);
    _releaseMain(escrow, 100e18);

    uint256 escrowed = 100e18 - RELEASE_TIP;
    uint256 expectedShares = usdsVault.previewDeposit(escrowed - ESCROW_TIP);
    vm.prank(RELAYER);
    daiUsdsFactory.deployAndExecute(args);

    assertEq(usdsVault.balanceOf(address(usdsVaultPortal)), expectedShares);
    assertEq(dai.balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP);
    assertEq(dai.balanceOf(escrow), 0);
    assertEq(usds.balanceOf(escrow), 0);
    assertEq(usdsVault.balanceOf(escrow), 0);
  }

  function test_GivenAMoveOutWithoutConversion_WhenTheReleaseAndTheRunLand_ThenTheMainPortalEscrowsTheAssets()
    external
  {
    _raiseSharePrice(daiVault, dai, 1.25e18);
    PositionEscrow.Args memory args = _args(Direction.Out);
    address escrow = noneFactory.predictEscrowAddress(args);
    uint256 shares = _releaseShares(daiVault, dai, daiVaultPortal, daiVaultExecutor, escrow, 80e18);

    assertEq(daiVault.balanceOf(escrow), shares - RELEASE_TIP, "the release pays the escrow in shares");
    uint256 redeemed = shares - RELEASE_TIP - ESCROW_TIP;
    uint256 expectedAssets = daiVault.previewRedeem(redeemed);
    uint256 portalBefore = dai.balanceOf(address(portal));

    vm.expectEmit(true, false, false, false, address(portal));
    emit Deposit(RECIPIENT_COMMITMENT, expectedAssets, bytes32(0), 0);
    vm.expectEmit(true, true, false, true, escrow);
    emit PositionEscrowExecuted(Direction.Out, RELAYER, redeemed, expectedAssets);
    vm.prank(RELAYER);
    noneFactory.deployAndExecute(args);

    assertEq(dai.balanceOf(address(portal)) - portalBefore, expectedAssets, "the main portal escrows the assets");
    assertEq(daiVault.balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP, "the relayer gets both tips in shares");
    assertEq(daiVault.balanceOf(escrow), 0);
    assertEq(dai.balanceOf(escrow), 0);
  }

  function test_GivenAMoveOutThroughDaiUsds_WhenTheReleaseAndTheRunLand_ThenTheMainPortalEscrowsDai() external {
    _raiseSharePrice(usdsVault, usds, 1.1e18);
    PositionEscrow.Args memory args = _args(Direction.Out);
    address escrow = daiUsdsFactory.predictEscrowAddress(args);
    uint256 shares = _releaseShares(usdsVault, usds, usdsVaultPortal, usdsVaultExecutor, escrow, 80e18);

    uint256 expectedAssets = usdsVault.previewRedeem(shares - RELEASE_TIP - ESCROW_TIP);
    uint256 portalBefore = dai.balanceOf(address(portal));
    vm.prank(RELAYER);
    daiUsdsFactory.deployAndExecute(args);

    assertEq(dai.balanceOf(address(portal)) - portalBefore, expectedAssets, "the main portal escrows dai");
    assertEq(usdsVault.balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP);
    assertEq(usdsVault.balanceOf(escrow), 0);
    assertEq(usds.balanceOf(escrow), 0);
    assertEq(dai.balanceOf(escrow), 0);
  }

  function test_GivenAnEscrowFundedAtTheTipOrBelow_WhenRun_ThenNothingHappens() external {
    PositionEscrow.Args memory args = _args(Direction.In);
    address escrow = noneFactory.predictEscrowAddress(args);
    dai.mint(escrow, ESCROW_TIP);

    vm.prank(RELAYER);
    assertEq(noneFactory.deployAndExecute(args), escrow);

    assertEq(escrow.code.length, 0, "an escrow with nothing to move is not deployed");
    assertEq(dai.balanceOf(RELAYER), 0);
  }

  function test_GivenAMoveInFundedInShares_WhenRun_ThenNothingHappens() external {
    PositionEscrow.Args memory args = _args(Direction.In);
    address escrow = noneFactory.predictEscrowAddress(args);
    _mintShares(daiVault, dai, escrow, 10e18);

    noneFactory.deployAndExecute(args);
    assertEq(escrow.code.length, 0, "a move in is funded only in main's asset");
  }

  function test_GivenAMoveOutFundedInMainsAsset_WhenRun_ThenNothingHappens() external {
    PositionEscrow.Args memory args = _args(Direction.Out);
    address escrow = noneFactory.predictEscrowAddress(args);
    dai.mint(escrow, 10e18);

    noneFactory.deployAndExecute(args);
    assertEq(escrow.code.length, 0, "a move out is funded only in shares");
  }

  function test_GivenAVaultWithNoLiquidity_WhenAMoveOutRuns_ThenItRevertsAndALaterRunCompletesIt() external {
    PositionEscrow.Args memory args = _args(Direction.Out);
    address escrow = noneFactory.predictEscrowAddress(args);
    uint256 shares = _releaseShares(daiVault, dai, daiVaultPortal, daiVaultExecutor, escrow, 80e18);
    uint256 redeemed = shares - RELEASE_TIP - ESCROW_TIP;

    daiVault.setLiquidity(0);
    vm.expectRevert(abi.encodeWithSelector(IERC4626Errors.ERC4626ExceededMaxRedeem.selector, escrow, redeemed, 0));
    vm.prank(RELAYER);
    noneFactory.deployAndExecute(args);
    assertEq(daiVault.balanceOf(escrow), shares - RELEASE_TIP, "the shares wait in the escrow");
    assertEq(daiVault.balanceOf(RELAYER), RELEASE_TIP, "a failed run pays no escrow tip");

    daiVault.setLiquidity(redeemed - 1);
    vm.expectRevert(
      abi.encodeWithSelector(IERC4626Errors.ERC4626ExceededMaxRedeem.selector, escrow, redeemed, redeemed - 1)
    );
    vm.prank(RELAYER);
    noneFactory.deployAndExecute(args);

    daiVault.setLiquidity(type(uint256).max);
    uint256 portalBefore = dai.balanceOf(address(portal));
    vm.prank(RELAYER);
    noneFactory.deployAndExecute(args);

    assertEq(dai.balanceOf(address(portal)) - portalBefore, redeemed, "the retry redeems every share at once");
    assertEq(daiVault.balanceOf(escrow), 0);
    assertEq(daiVault.balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP, "the escrow tip is paid once");
  }

  function test_GivenAVaultWhoseMaxRedeemRoundsDown_WhenAMoveOutRuns_ThenItRedeemsEveryShare() external {
    RoundingDownVault vault = new RoundingDownVault(IERC20(address(dai)));
    OxidePortal vaultPortal = _newPositionPortal(address(vault), bytes32(uint256(0x20D)));
    PlainWithdrawalExecutor executor =
      new PlainWithdrawalExecutor(address(vaultPortal), 0, address(0), OWNER, ethUsdFeed);
    PositionEscrowFactory factory =
      new PositionEscrowFactory(_route(vault, Conversion.None, address(0)), portal, vaultPortal);
    PositionEscrow.Args memory args = _args(Direction.Out);
    address escrow = factory.predictEscrowAddress(args);
    uint256 shares = _releaseShares(vault, dai, vaultPortal, executor, escrow, 80e18);
    assertEq(vault.maxRedeem(escrow), shares - RELEASE_TIP - 1, "the vault reports one share less than it redeems");

    uint256 portalBefore = dai.balanceOf(address(portal));
    factory.deployAndExecute(args);

    assertEq(dai.balanceOf(address(portal)) - portalBefore, shares - RELEASE_TIP - ESCROW_TIP);
    assertEq(vault.balanceOf(escrow), 0);
  }

  function test_GivenAnIlliquidVault_WhenTheOwnerSignsARecovery_ThenTheSharesGoToTheTarget() external {
    PositionEscrow.Args memory args = _args(Direction.Out);
    address escrow = noneFactory.predictEscrowAddress(args);
    uint256 shares = _releaseShares(daiVault, dai, daiVaultPortal, daiVaultExecutor, escrow, 80e18);
    daiVault.setLiquidity(0);
    noneFactory.deploy(args);

    uint256 deadline = block.timestamp + 1 hours;
    bytes memory signature =
      _eoaSign(OWNER_KEY, _recoverERC20Digest(escrow, target, address(daiVault), REQUEST_NONCE, deadline));
    PositionEscrow(escrow)
      .recoverERC20(RECOVERY_SALT, escrowOwner, signature, target, address(daiVault), REQUEST_NONCE, deadline);

    assertEq(daiVault.balanceOf(target), shares - RELEASE_TIP);
    assertEq(daiVault.balanceOf(escrow), 0);
  }

  function test_GivenABrokenConverter_WhenAMoveOutRuns_ThenItRevertsAndALaterRunCompletesIt() external {
    PositionEscrow.Args memory args = _args(Direction.Out);
    address escrow = daiUsdsFactory.predictEscrowAddress(args);
    uint256 shares = _releaseShares(usdsVault, usds, usdsVaultPortal, usdsVaultExecutor, escrow, 80e18);

    converter.setBroken(true);
    vm.expectRevert(MockDaiUsds.MockDaiUsds__Paused.selector);
    daiUsdsFactory.deployAndExecute(args);
    assertEq(usdsVault.balanceOf(escrow), shares - RELEASE_TIP, "the shares wait in the escrow");

    converter.setBroken(false);
    daiUsdsFactory.deployAndExecute(args);
    assertEq(usdsVault.balanceOf(escrow), 0);
  }

  function test_GivenADrainedEscrow_WhenItIsFundedAgain_ThenASecondRunMovesTheNewFunds() external {
    PositionEscrow.Args memory args = _args(Direction.In);
    address escrow = noneFactory.predictEscrowAddress(args);
    dai.mint(escrow, 10e18);
    noneFactory.deployAndExecute(args);
    uint256 first = daiVault.balanceOf(address(daiVaultPortal));

    dai.mint(escrow, 20e18);
    vm.prank(RELAYER);
    noneFactory.deployAndExecute(args);

    assertEq(daiVault.balanceOf(address(daiVaultPortal)) - first, daiVault.previewDeposit(20e18 - ESCROW_TIP));
    assertEq(dai.balanceOf(RELAYER), ESCROW_TIP);
  }

  function test_GivenACallerThatIsNotTheFactory_WhenItRunsAnEscrow_ThenReverts() external {
    PositionEscrow escrow = PositionEscrow(noneFactory.deploy(_args(Direction.In)));
    dai.mint(address(escrow), 10e18);
    vm.prank(RELAYER);
    vm.expectRevert(EscrowBase.EscrowBase__NotFactory.selector);
    escrow.execute(RELAYER);
  }

  function test_GivenTheImplementation_WhenItsArgumentsAreRead_ThenReverts() external {
    PositionEscrow implementation = PositionEscrow(noneFactory.IMPLEMENTATION());
    vm.expectRevert(EscrowBase.EscrowBase__NotClone.selector);
    implementation.direction();
  }

  function test_GivenTheArguments_ThenTheCloneReportsThem() external {
    PositionEscrow.Args memory args = _args(Direction.Out);
    PositionEscrow escrow = PositionEscrow(noneFactory.deploy(args));
    assertEq(uint8(escrow.direction()), uint8(Direction.Out));
    assertEq(escrow.recipientCommitment(), RECIPIENT_COMMITMENT);
    assertEq(escrow.recoveryCommitment(), args.recoveryCommitment);
    assertEq(escrow.relayerTip(), ESCROW_TIP);
    assertEq(escrow.nonce(), ESCROW_NONCE);
    assertEq(noneFactory.deploy(args), address(escrow), "a second deploy is a no-op");
    assertTrue(
      noneFactory.predictEscrowAddress(_args(Direction.In)) != address(escrow), "the direction is in the address"
    );
  }

  function _route(IERC4626 _vault, Conversion _conversion, address _converter)
    internal
    view
    returns (PositionRoute memory)
  {
    return
      PositionRoute({mainAsset: IERC20(address(dai)), vault: _vault, conversion: _conversion, converter: _converter});
  }

  function _args(Direction _direction) internal view returns (PositionEscrow.Args memory) {
    return PositionEscrow.Args({
      direction: _direction,
      recipientCommitment: RECIPIENT_COMMITMENT,
      recoveryCommitment: RecoveryCommitmentLib.deriveRecoveryCommitment(RECOVERY_SALT, escrowOwner),
      relayerTip: ESCROW_TIP,
      nonce: ESCROW_NONCE
    });
  }

  function _releaseMain(address _escrow, uint256 _amount) internal {
    dai.mint(address(portal), _amount);
    vm.prank(RELAYER);
    portal.withdraw(
      _positionWithdrawArgs(
        portal, address(plainWithdrawalExecutor), _amount, abi.encode(_escrow, RELEASE_TIP), abi.encodePacked(RELAYER)
      )
    );
  }

  function _releaseShares(
    IERC4626 _vault,
    TestERC20 _asset,
    OxidePortal _positionPortal,
    PlainWithdrawalExecutor _executor,
    address _escrow,
    uint256 _assets
  ) internal returns (uint256 shares) {
    shares = _mintShares(_vault, _asset, address(_positionPortal), _assets);
    vm.prank(RELAYER);
    _positionPortal.withdraw(
      _positionWithdrawArgs(
        _positionPortal, address(_executor), shares, abi.encode(_escrow, RELEASE_TIP), abi.encodePacked(RELAYER)
      )
    );
  }

  function _mintShares(IERC4626 _vault, TestERC20 _asset, address _to, uint256 _assets)
    internal
    returns (uint256 shares)
  {
    _asset.mint(address(this), _assets);
    _asset.approve(address(_vault), _assets);
    shares = _vault.deposit(_assets, _to);
  }

  function _raiseSharePrice(MockERC4626Vault _vault, TestERC20 _asset, uint256 _price) internal {
    uint256 seed = 1000e18;
    _mintShares(_vault, _asset, address(this), seed);
    _asset.mint(address(_vault), (seed * (_price - 1e18)) / 1e18);
  }

  function _recoverERC20Digest(address _escrow, address _target, address _token, bytes32 _nonce, uint256 _deadline)
    internal
    view
    returns (bytes32)
  {
    return keccak256(abi.encode(_escrow, block.chainid, _target, _token, _nonce, _deadline));
  }

  function _eoaSign(uint256 _key, bytes32 _digest) internal pure returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(_key, MessageHashUtils.toEthSignedMessageHash(_digest));
    return abi.encodePacked(r, s, v);
  }
}
