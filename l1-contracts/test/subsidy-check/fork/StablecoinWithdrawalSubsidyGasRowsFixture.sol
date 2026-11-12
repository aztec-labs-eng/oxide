// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";

import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {StablecoinWithdrawalExecutor, WETH} from "@periphery/StablecoinWithdrawalExecutor.sol";
import {StablecoinWithdrawalSubsidy} from "@periphery/StablecoinWithdrawalSubsidy.sol";
import {USDT} from "@periphery/ThreePoolLib.sol";

import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";
import {CeilingRule} from "@test/subsidy-check/fork/CeilingRule.sol";
import {RelayerCoverRule} from "@test/subsidy-check/fork/RelayerCoverRule.sol";
import {
  StablecoinWithdrawalSubsidyRouteFixture
} from "@test/subsidy-check/fork/StablecoinWithdrawalSubsidyRouteFixture.sol";

interface VmCooling {
  function cool(address) external;
}

abstract contract StablecoinWithdrawalSubsidyGasRowsFixture is StablecoinWithdrawalSubsidyRouteFixture {
  string internal constant SEEDS = "../environments/deployments/seeds/v6-prod/";
  IERC20 internal constant SUSDS = IERC20(0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD);
  IERC20 internal constant STEAKUSDC = IERC20(0xbeef088055857739C12CD3765F20b7679Def0f51);
  uint256 internal constant SKIPPED_GAS_SHARE = 1;
  uint256 internal constant DONATION = 1;
  uint256 internal constant POT = 1_000_000 ether;

  struct Row {
    string name;
    OxidePortal portal;
    StablecoinWithdrawalExecutor executor;
    StablecoinWithdrawalSubsidy subsidy;
    IERC20 token;
    uint8 route;
    uint256 daiForGas;
    address recipient;
  }

  struct Measurement {
    string row;
    uint256 txGas;
    uint256 priced;
    bytes outer;
  }

  OxidePortal internal susdsPortal;
  OxidePortal internal steakusdcPortal;
  address internal gasRelayer;
  address internal holderRelayer;
  IERC20 internal rowToken;
  string[] internal stagedRows;
  mapping(string row => Row) internal rows;
  uint256 internal lastGross;
  uint256 internal lastPaid;

  function setUp() public virtual override {
    super.setUp();
    RelayerTransaction.requireIsolation();
    susdsPortal = _buildPortal(address(SUSDS));
    deal(address(SUSDS), address(susdsPortal), RELAY_PORTAL_FLOAT);
    deal(address(SUSDS), WITHDRAWAL_FEE_BENEFICIARY, 1);
    steakusdcPortal = _buildPortal(address(STEAKUSDC));
    deal(address(STEAKUSDC), address(steakusdcPortal), RELAY_PORTAL_FLOAT);
    deal(address(STEAKUSDC), WITHDRAWAL_FEE_BENEFICIARY, 1);
    gasRelayer = makeAddr("withdrawalGasRowsRelayer");
    holderRelayer = makeAddr("withdrawalGasRowsHolderRelayer");
    _dealDai(holderRelayer, 1);
    deal(address(SUSDS), holderRelayer, 1);
    deal(address(STEAKUSDC), holderRelayer, 1);
    teeSigner = TEST_TEE_SIGNER;
    teePk = TEST_TEE_PK;
    _registerSigner();

    _stageRows();

    assertEq(DAI_TOKEN.balanceOf(gasRelayer), 0, "the relayer must hold no DAI");
    assertEq(SUSDS.balanceOf(gasRelayer), 0, "the relayer must hold no sUSDS");
    assertEq(STEAKUSDC.balanceOf(gasRelayer), 0, "the relayer must hold no steakUSDC");
  }

  function _stageRows() internal virtual;

  function _stageRow(string memory _row) internal {
    string memory json = vm.readFile(GAS_ROWS);
    string memory key = string.concat(".rows.", _row);
    string memory bridge = vm.parseJsonString(json, string.concat(key, ".row"));
    require(
      keccak256(bytes(vm.parseJsonString(json, string.concat(key, ".intent")))) == keccak256("withdrawal"),
      "the withdrawal fixture stages only withdrawal rows"
    );
    Row storage r = rows[_row];
    r.name = _row;
    r.token = _tokenNamed(bridge);
    r.portal = _portalOf(r.token);
    r.executor = new StablecoinWithdrawalExecutor(
      address(r.portal), _seedWithdrawalFee(bridge), WITHDRAWAL_FEE_BENEFICIARY, CHAINLINK_ETH_USD
    );
    r.subsidy = _newStablecoinWithdrawalSubsidy(r.executor, CHAINLINK_ETH_USD);
    deal(address(r.token), address(r.subsidy), POT);
    vm.prank(OWNER);
    r.subsidy.setPricing(StablecoinWithdrawalSubsidy.Pricing({startPriceWei: 0, maxSubsidy: POT}));
    r.route = _routeOf(bridge, vm.parseJsonString(json, string.concat(key, ".output")));
    r.daiForGas = _daiForGas(vm.parseJsonString(json, string.concat(key, ".gasShare")));
    r.recipient = makeAddr(string.concat("withdrawalGasRowsRecipient.", _row));
    _donate(r, vm.parseJsonString(json, string.concat(key, ".donated")));
    stagedRows.push(_row);
  }

  function _portalOf(IERC20 _token) internal view returns (OxidePortal) {
    if (address(_token) == address(DAI_TOKEN)) return portal;
    if (address(_token) == address(STEAKUSDC)) return steakusdcPortal;
    return susdsPortal;
  }

  function _tokenNamed(string memory _name) internal pure returns (IERC20) {
    bytes32 name = keccak256(bytes(_name));
    if (name == keccak256("dai")) return DAI_TOKEN;
    if (name == keccak256("steakusdc")) return STEAKUSDC;
    require(name == keccak256("susds"), "the fixture has no bridge of this name");
    return SUSDS;
  }

  function _tokenName(IERC20 _token) internal pure returns (string memory) {
    if (address(_token) == address(DAI_TOKEN)) return "dai";
    if (address(_token) == address(STEAKUSDC)) return "steakusdc";
    require(address(_token) == address(SUSDS), "no gas row names this token");
    return "susds";
  }

  function _routeOf(string memory _bridge, string memory _output) internal pure returns (uint8) {
    bytes32 output = keccak256(bytes(_output));
    if (output == keccak256(bytes(_bridge))) return ROUTE_DAI;
    require(keccak256(bytes(_bridge)) == keccak256("dai"), "only the DAI executor swaps its asset");
    if (output == keccak256("usdc")) return ROUTE_USDC;
    require(output == keccak256("usdt"), "the fixture has no route to this output");
    return ROUTE_USDT;
  }

  function _donate(Row storage _r, string memory _donated) internal {
    bytes32 donated = keccak256(bytes(_donated));
    if (donated == keccak256("none")) return;
    require(
      donated == keccak256("all") || donated == keccak256("allButWeth"), "the fixture has no donated state of this name"
    );
    deal(address(_r.token), address(_r.executor), DONATION);
    deal(address(USDT), address(_r.executor), DONATION);
    if (donated == keccak256("all")) {
      deal(address(WETH), address(_r.executor), DONATION);
    }
  }

  function _daiForGas(string memory _gasShare) internal pure returns (uint256) {
    bytes32 share = keccak256(bytes(_gasShare));
    if (share == keccak256("none")) return 0;
    if (share == keccak256("paid")) return GAS_SHARE;
    require(share == keccak256("skipped"), "the fixture has no gas share of this name");
    return SKIPPED_GAS_SHARE;
  }

  function _seed(string memory _path) internal view returns (string memory) {
    return vm.readFile(string.concat(SEEDS, _path));
  }

  function _bridgeSeed(string memory _bridge) internal view returns (string memory) {
    return _seed(string.concat("bridges/brg-", _bridge, "-v6.json"));
  }

  function _seedWithdrawalFee(string memory _bridge) internal view returns (uint256) {
    return vm.parseJsonUint(_bridgeSeed(_bridge), ".deployment.withdrawalFee");
  }

  function _select(Row memory _r, uint256 _tip) internal {
    portal = _r.portal;
    stablecoinWithdrawalExecutor = _r.executor;
    stablecoinWithdrawalSubsidy = _r.subsidy;
    rowToken = _r.token;
    route.route = _r.route;
    route.daiForGas = _r.daiForGas;
    route.relayerTip = _tip;
  }

  function _withdrawCall(Row memory _r, uint256 _tip) internal returns (bytes memory) {
    _select(_r, _tip);
    return _relayedWithdrawalCall(_r.recipient, DEEPEST_WITHDRAWAL_PATH_DEPTH);
  }

  function _outer(Row memory _r, bytes memory _inner, uint256 _minPayout, uint256 _gasToCover, uint256 _tokenWeiPerEth)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encodeCall(
      OperationExecutor.execute, (address(_r.subsidy), _inner, _r.token, _minPayout, _gasToCover, _tokenWeiPerEth)
    );
  }

  function _send(address _relayer, Row memory _r, bytes memory _outerCall, uint256 _limit)
    internal
    returns (bool ok, uint256 payout, uint256 txGas)
  {
    uint256 potBefore = _r.token.balanceOf(address(_r.subsidy));
    _coolEveryAccountOfTheRelay(_r.recipient);
    VmCooling(address(vm)).cool(_relayer);
    vm.prank(_relayer, _relayer);
    bytes memory ret;
    (ok, ret) = address(operationExecutor).call{gas: _limit}(_outerCall);
    if (ok) {
      Vm.Gas memory g = vm.lastCallGas();
      lastGross = g.gasTotalUsed;
      lastRelayRefund = uint256(int256(g.gasRefunded));
      payout = abi.decode(ret, (uint256));
      txGas = RelayerTransaction.lastIsolatedTxGas();
      lastPaid = potBefore - _r.token.balanceOf(address(_r.subsidy));
    }
  }

  function _measure(address _relayer, Row memory _r, bytes memory _outerCall) internal returns (Measurement memory m) {
    (bool ok,, uint256 txGas) = _send(_relayer, _r, _outerCall, RelayerCoverRule.SIMULATION_GAS_LIMIT);
    require(ok, "the relay reverted");
    assertTrue(_r.portal.$isWithdrawalSpent(RELAYED_WITHDRAWAL_ID), "the withdrawal lands");
    m.txGas = txGas;
    m.priced = _recoverPricedGas(lastPaid, Math.min(tx.gasprice, block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI));
    m.outer = _outerCall;
    m.row = _r.name;
  }

  function _recoverPricedGas(uint256 _subsidy, uint256 _price) internal view returns (uint256 priced) {
    uint256 price = _price;
    uint256 tokenWeiPerEth = _chainlinkTokenWeiPerEth();
    priced = Math.mulDiv(_subsidy, 1e18, price * tokenWeiPerEth, Math.Rounding.Ceil);
    assertEq(
      Math.mulDiv(priced * price, tokenWeiPerEth, 1e18),
      _subsidy,
      "the subsidy is not the price of whole gas units: the cap or the pot bound it"
    );
  }

  function _checkRow(string memory _row) internal {
    Row memory r = rows[_row];
    bytes memory outer = _outer(r, _withdrawCall(r, RELAYED_WITHDRAWAL_TIP), 0, 0, 0);
    uint256 snapshot = vm.snapshotState();
    Measurement memory holder = _measure(holderRelayer, r, outer);
    console2.log("  holder: tx gas", holder.txGas, "priced", holder.priced);
    assertLe(
      holder.priced,
      holder.txGas,
      string.concat(_row, ": the subsidy priced more gas than a relayer that holds the token used")
    );
    vm.revertToState(snapshot);
    _assertGasRow(_measure(gasRelayer, r, outer), r);
    _assertTheCeilingBounds(_row, r, holder.txGas);
  }

  function _assertTheCeilingBounds(string memory _row, Row memory _r, uint256 _chainCost) internal view {
    string memory json = vm.readFile(GAS_ROWS);
    string memory key = string.concat(".rows.", _row);
    bool nothingDonated =
      keccak256(bytes(vm.parseJsonString(json, string.concat(key, ".donated")))) == keccak256("none");
    bool shareSkipped =
      keccak256(bytes(vm.parseJsonString(json, string.concat(key, ".gasShare")))) == keccak256("skipped");
    if (nothingDonated && !shareSkipped) {
      uint256 ceiling = _routeCeiling(_r);
      console2.log("  route ceiling", ceiling, "chain cost", _chainCost);
      CeilingRule.assertBoundsTheHonestCost(_row, ceiling, _chainCost);
    }
  }

  function _routeCeiling(Row memory _r) internal view returns (uint256 ceiling) {
    StablecoinWithdrawalSubsidy subsidy = _r.subsidy;
    if (_r.route == ROUTE_USDC) {
      ceiling = subsidy.USDC_ROUTE_GAS_CEILING();
    } else if (_r.route == ROUTE_USDT) {
      ceiling = subsidy.USDT_ROUTE_GAS_CEILING();
    } else {
      ceiling = subsidy.WITHDRAWAL_GAS_CEILING();
    }
    if (_r.daiForGas > 0) {
      ceiling += subsidy.GAS_SHARE_GAS_CEILING();
    }
  }

  function _assertGasRow(Measurement memory m, Row memory _r) internal {
    string memory json = vm.readFile(GAS_ROWS);
    string memory key = string.concat(".rows.", m.row);
    uint256 coverGas = vm.parseJsonUint(json, string.concat(key, ".coverGas"));
    uint256 unpricedGas = vm.parseJsonUint(json, string.concat(key, ".unpricedGas"));

    assertLe(m.priced, m.txGas, string.concat(m.row, ": the subsidy priced more gas than the transaction used"));
    uint256 chainCover = _chainCover(m.txGas);
    uint256 chainUnpriced = chainCover - m.priced;
    uint256 floorGas = RelayerCoverRule.calldataFloorGas(m.outer);

    console2.log(m.row);
    console2.log("  tx gas", m.txGas, "priced", m.priced);
    console2.log("  chain cover", chainCover, "chain unpriced", chainUnpriced);
    console2.log("  refund", lastRelayRefund, "calldata floor", floorGas);

    assertEq(
      vm.parseJsonString(json, string.concat(key, ".row")),
      _tokenName(IERC20(address(_r.subsidy.TOKEN()))),
      string.concat(m.row, ": the gas row names another bridge")
    );
    assertLe(chainCover, coverGas, string.concat(m.row, ": coverGas sits under the relay on chain"));
    assertLe(
      coverGas, (chainCover * 110) / 100, string.concat(m.row, ": coverGas is more than 10% above the relay on chain")
    );
    assertLe(
      chainUnpriced,
      unpricedGas,
      string.concat(m.row, ": unpricedGas sits under the gas that the subsidy does not price")
    );
    assertLe(
      unpricedGas,
      chainUnpriced + 500,
      string.concat(m.row, ": unpricedGas is more than 500 gas above the gas that the subsidy does not price")
    );
    assertLe(floorGas, m.txGas, string.concat(m.row, ": the EIP-7623 calldata floor sets the transaction gas"));
  }

  function _chainCover(uint256 _txGas) internal view returns (uint256) {
    string memory json = vm.readFile(GAS_ROWS);
    return _txGas + vm.parseJsonUint(json, ".relayerCalldataPadding");
  }

  function _fund(address _to, uint256 _amount) internal override {
    if (address(rowToken) == address(SUSDS) || address(rowToken) == address(STEAKUSDC)) {
      deal(address(rowToken), _to, rowToken.balanceOf(_to) + _amount);
    } else {
      _dealDai(_to, _amount);
    }
  }

  function _payoutToken() internal view override returns (IERC20) {
    return address(rowToken) == address(0) ? DAI_TOKEN : rowToken;
  }
}
