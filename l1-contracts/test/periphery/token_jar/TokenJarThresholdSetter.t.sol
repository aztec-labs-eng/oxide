// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {CheckpointLog} from "@aztec/core/libraries/compressed-data/CheckpointLog.sol";
import {ETH_PER_FEE_ASSET_PRECISION} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {IHaveVersion, IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Slot, Timestamp} from "@aztec/shared/libraries/TimeMath.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IExchangeReleaser} from "@periphery/interfaces/IExchangeReleaser.sol";
import {ChainlinkLib} from "@periphery/ChainlinkLib.sol";
import {TokenJarThresholdSetter} from "@periphery/token_jar/TokenJarThresholdSetter.sol";
import {Errors} from "@periphery/Errors.sol";
import {MockRegistry} from "@test/fixtures/MockRegistry.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

uint256 constant MAX_RELEASE_LENGTH = 20;

contract TokenJarThresholdSetterTest is Test {
  uint256 internal constant TARGET_USD = 45e18;
  uint256 internal constant ETH_USD = 3000e8;
  uint256 internal constant ETH_PER_AZTEC = 5_000_000;
  uint256 internal constant THRESHOLD = 3000e18;
  uint256 internal constant LATEST_CHECKPOINT = 500;
  uint256 internal constant ROLLUP_VERSION = 7;
  uint256 internal constant MAX_CHECKPOINT_AGE = 15 minutes;
  uint256 internal constant MAX_FEED_AGE = 1 hours + ChainlinkLib.HEARTBEAT_GRACE;
  uint256 internal constant CLOSED = type(uint256).max;

  MintableToken internal aztec;
  address internal recipient = makeAddr("recipient");
  MockV3Aggregator internal feed;
  MockRollup internal rollup;
  MockRegistry internal registry;
  TokenJarThresholdSetter internal setter;
  MockExchangeReleaser internal releaser;

  function setUp() public {
    vm.warp(1_800_000_000);
    aztec = new MintableToken("Aztec", "AZTEC", 18);
    feed = new MockV3Aggregator(8, int256(ETH_USD));
    rollup = new MockRollup(IERC20(address(aztec)));
    rollup.setLatestCheckpoint(LATEST_CHECKPOINT, ETH_PER_AZTEC, block.timestamp);
    registry = new MockRegistry();
    registry.setRollup(ROLLUP_VERSION, IHaveVersion(address(rollup)));
    registry.setCanonicalRollup(IHaveVersion(address(rollup)));
    setter = _deploySetter();
    releaser = new MockExchangeReleaser(address(aztec), recipient, setter.quote(), address(setter));
  }

  function test_constructor_pinsTheRollupItsFeeAssetAndTheRecipient() public view {
    assertEq(address(setter.ROLLUP()), address(rollup));
    assertEq(address(setter.AZTEC()), address(aztec));
    assertEq(setter.RECIPIENT(), recipient);
  }

  function test_constructor_revertsOnAZeroRecipient() public {
    vm.expectRevert(Errors.TokenJarThresholdSetter__ZeroRecipient.selector);
    new TokenJarThresholdSetter(
      IRegistry(address(registry)), ROLLUP_VERSION, AggregatorV3Interface(address(feed)), address(0), TARGET_USD
    );
  }

  function test_constructor_revertsOnAFeedWithoutCode() public {
    vm.expectRevert(Errors.TokenJarThresholdSetter__FeedWithoutCode.selector);
    new TokenJarThresholdSetter(
      IRegistry(address(registry)), ROLLUP_VERSION, AggregatorV3Interface(address(0xFEED)), recipient, TARGET_USD
    );
  }

  function test_constructor_revertsOnAZeroTarget() public {
    vm.expectRevert(Errors.TokenJarThresholdSetter__ZeroTargetUsd.selector);
    new TokenJarThresholdSetter(
      IRegistry(address(registry)), ROLLUP_VERSION, AggregatorV3Interface(address(feed)), recipient, 0
    );
  }

  function test_quote_isTheTargetValueInTheFeeAsset() public {
    rollup.setLatestCheckpoint(LATEST_CHECKPOINT, 5_839_016, block.timestamp);
    assertEq(setter.quote(), 2_568_925_997_120_062_695_496);
  }

  function test_quote_scalesByTheFeedDecimals() public {
    feed = new MockV3Aggregator(18, int256(ETH_USD * 1e10));
    assertEq(_deploySetter().quote(), THRESHOLD);
  }

  function test_quote_isClosedOnAStaleCheckpoint() public {
    vm.warp(block.timestamp + MAX_CHECKPOINT_AGE);
    feed.setUpdatedAt(block.timestamp);
    assertEq(setter.quote(), THRESHOLD);
    vm.warp(block.timestamp + 1);
    feed.setUpdatedAt(block.timestamp);
    assertEq(setter.quote(), CLOSED);
  }

  function test_quote_isClosedOnAStaleFeed() public {
    feed.setUpdatedAt(block.timestamp - MAX_FEED_AGE);
    assertEq(setter.quote(), THRESHOLD);
    feed.setUpdatedAt(block.timestamp - MAX_FEED_AGE - 1);
    assertEq(setter.quote(), CLOSED);
  }

  function test_quote_isClosedWithoutAnEthPrice() public {
    feed.setAnswer(0);
    assertEq(setter.quote(), CLOSED);
  }

  function test_quote_isClosedOnAZeroAztecPrice() public {
    rollup.setLatestCheckpoint(LATEST_CHECKPOINT, 0, block.timestamp);
    assertEq(setter.quote(), CLOSED);
  }

  function test_quote_isClosedWhenThePinnedRollupIsNotCanonical() public {
    MockRollup next = new MockRollup(IERC20(address(aztec)));
    next.setLatestCheckpoint(LATEST_CHECKPOINT, ETH_PER_AZTEC / 2, block.timestamp);
    registry.setRollup(ROLLUP_VERSION + 1, IHaveVersion(address(next)));
    registry.setCanonicalRollup(IHaveVersion(address(next)));
    assertEq(setter.quote(), CLOSED);
  }

  function test_update_writesTheQuoteAndBumpsTheNonce() public {
    rollup.setLatestCheckpoint(LATEST_CHECKPOINT, ETH_PER_AZTEC / 2, block.timestamp);
    setter.update(IExchangeReleaser(address(releaser)));
    assertEq(releaser.threshold(), 2 * THRESHOLD);
    assertEq(releaser.resource(), address(aztec));
    assertEq(releaser.resourceRecipient(), recipient);
    assertEq(releaser.maxReleaseLength(), MAX_RELEASE_LENGTH);
    assertEq(releaser.nonce(), 1);
  }

  function test_update_revertsWhenTheQuoteIsUnchanged() public {
    vm.expectRevert(
      abi.encodeWithSelector(Errors.TokenJarThresholdSetter__ChangeTooSmall.selector, THRESHOLD, THRESHOLD)
    );
    setter.update(IExchangeReleaser(address(releaser)));
    assertFalse(setter.canUpdate(IExchangeReleaser(address(releaser))));
  }

  function test_update_acceptsARiseOfTwoPercent() public {
    uint256 current = (THRESHOLD * 50) / 51;
    releaser.forceThreshold(current);
    assertTrue(setter.canUpdate(IExchangeReleaser(address(releaser))));
    setter.update(IExchangeReleaser(address(releaser)));
    assertEq(releaser.threshold(), THRESHOLD);
  }

  function test_update_revertsBelowARiseOfTwoPercent() public {
    uint256 current = (THRESHOLD * 50) / 51 + 1;
    releaser.forceThreshold(current);
    assertFalse(setter.canUpdate(IExchangeReleaser(address(releaser))));
    vm.expectRevert(abi.encodeWithSelector(Errors.TokenJarThresholdSetter__ChangeTooSmall.selector, current, THRESHOLD));
    setter.update(IExchangeReleaser(address(releaser)));
  }

  function test_update_acceptsAFallOfTwoPercent() public {
    uint256 current = (THRESHOLD * 50 + 48) / 49;
    releaser.forceThreshold(current);
    assertTrue(setter.canUpdate(IExchangeReleaser(address(releaser))));
    setter.update(IExchangeReleaser(address(releaser)));
    assertEq(releaser.threshold(), THRESHOLD);
  }

  function test_update_revertsBelowAFallOfTwoPercent() public {
    uint256 current = (THRESHOLD * 50 + 48) / 49 - 1;
    releaser.forceThreshold(current);
    assertFalse(setter.canUpdate(IExchangeReleaser(address(releaser))));
    vm.expectRevert(abi.encodeWithSelector(Errors.TokenJarThresholdSetter__ChangeTooSmall.selector, current, THRESHOLD));
    setter.update(IExchangeReleaser(address(releaser)));
  }

  function test_update_writesItsTermsOverOtherTerms() public {
    MockExchangeReleaser other = new MockExchangeReleaser(address(0xBAD), address(0xBAD), 1, address(setter));
    setter.update(IExchangeReleaser(address(other)));
    assertEq(other.resource(), address(aztec));
    assertEq(other.resourceRecipient(), recipient);
    assertEq(other.threshold(), THRESHOLD);
  }

  function test_update_closesTheJarWithoutAPrice() public {
    feed.setAnswer(0);
    setter.update(IExchangeReleaser(address(releaser)));
    assertEq(releaser.threshold(), CLOSED);
  }

  function test_update_closesTheJarWhenTheFeedReverts() public {
    vm.mockCallRevert(address(feed), abi.encodeCall(AggregatorV3Interface.latestRoundData, ()), "No access");
    setter.update(IExchangeReleaser(address(releaser)));
    assertEq(releaser.threshold(), CLOSED);
  }

  function test_update_revertsWhileTheJarStaysClosed() public {
    feed.setAnswer(0);
    setter.update(IExchangeReleaser(address(releaser)));
    assertFalse(setter.canUpdate(IExchangeReleaser(address(releaser))));
    vm.expectRevert(abi.encodeWithSelector(Errors.TokenJarThresholdSetter__ChangeTooSmall.selector, CLOSED, CLOSED));
    setter.update(IExchangeReleaser(address(releaser)));
  }

  function test_update_reopensTheJarWhenAPriceReturns() public {
    feed.setAnswer(0);
    setter.update(IExchangeReleaser(address(releaser)));
    feed.setAnswer(int256(ETH_USD));
    setter.update(IExchangeReleaser(address(releaser)));
    assertEq(releaser.threshold(), THRESHOLD);
    assertEq(releaser.nonce(), 2);
  }

  function testFuzz_quote_coversTheTargetValue(uint256 _ethPerAztec, uint256 _ethUsd) public {
    _ethPerAztec = bound(_ethPerAztec, 100, 1e14);
    _ethUsd = bound(_ethUsd, 1e8, 1e13);
    rollup.setLatestCheckpoint(LATEST_CHECKPOINT, _ethPerAztec, block.timestamp);
    feed.setAnswer(int256(_ethUsd));
    uint256 threshold = setter.quote();
    uint256 targetValue = TARGET_USD * ETH_PER_FEE_ASSET_PRECISION * 10 ** feed.decimals();
    assertGe(threshold * _ethPerAztec * _ethUsd, targetValue);
    assertLt((threshold - 1) * _ethPerAztec * _ethUsd, targetValue);
  }

  function _deploySetter() internal returns (TokenJarThresholdSetter) {
    return new TokenJarThresholdSetter(
      IRegistry(address(registry)), ROLLUP_VERSION, AggregatorV3Interface(address(feed)), recipient, TARGET_USD
    );
  }
}

contract MockExchangeReleaser {
  address public immutable CONFIG_SETTER;
  address public resource;
  address public resourceRecipient;
  uint256 public threshold;
  uint256 public maxReleaseLength;
  uint256 public nonce;

  constructor(address _resource, address _recipient, uint256 _threshold, address _configSetter) {
    resource = _resource;
    resourceRecipient = _recipient;
    threshold = _threshold;
    maxReleaseLength = MAX_RELEASE_LENGTH;
    CONFIG_SETTER = _configSetter;
  }

  function setConfig(address _resource, address _recipient, uint256 _threshold, uint256 _maxReleaseLength) external {
    require(msg.sender == CONFIG_SETTER, "MockExchangeReleaser: not the config setter");
    resource = _resource;
    resourceRecipient = _recipient;
    threshold = _threshold;
    maxReleaseLength = _maxReleaseLength;
    nonce++;
  }

  function forceThreshold(uint256 _threshold) external {
    threshold = _threshold;
  }
}

contract MockRollup {
  IERC20 internal feeAsset;
  uint256 internal latestCheckpoint;
  uint256 internal price;
  uint256 internal proposedAt;

  constructor(IERC20 _feeAsset) {
    feeAsset = _feeAsset;
  }

  function getFeeAsset() external view returns (IERC20) {
    return feeAsset;
  }

  function getPendingCheckpointNumber() external view returns (uint256) {
    return latestCheckpoint;
  }

  function getCheckpoint(uint256 _checkpointNumber) external view returns (CheckpointLog memory log) {
    require(_checkpointNumber == latestCheckpoint, "MockRollup: not the latestCheckpoint");
    log.slotNumber = Slot.wrap(_checkpointNumber);
    log.feeHeader.ethPerFeeAsset = price;
  }

  function getTimestampForSlot(Slot _slot) external view returns (Timestamp) {
    require(Slot.unwrap(_slot) == latestCheckpoint, "MockRollup: not the latestCheckpoint slot");
    return Timestamp.wrap(proposedAt);
  }

  function setLatestCheckpoint(uint256 _latestCheckpoint, uint256 _price, uint256 _proposedAt) external {
    latestCheckpoint = _latestCheckpoint;
    price = _price;
    proposedAt = _proposedAt;
  }
}
