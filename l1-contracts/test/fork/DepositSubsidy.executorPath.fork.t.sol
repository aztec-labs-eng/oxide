// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {SweepGasCeilings} from "@test/helpers/SweepGasCeilings.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {DAI, USDC, USDT, THREE_POOL} from "@periphery/ThreePoolLib.sol";
import {IOperationExecutor} from "@periphery/interfaces/IOperationExecutor.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";

import {DaiRelayForkFixture} from "@test/fork/DaiRelayForkFixture.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";
import {DEPOSIT_SWEEP_TIP} from "@test/helpers/ForwardingTableFixture.sol";
import {Intents} from "@periphery/Intent.sol";

interface VmCooling {
  function cool(address) external;
}

contract DepositSubsidyExecutorPathForkTest is DaiRelayForkFixture {
  uint256 internal constant DEPOSIT = 100 ether;
  uint256 internal constant STABLE_DEPOSIT = 100e6;
  bytes32 internal constant USDC_IMPLEMENTATION_SLOT =
    0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3;
  uint256 internal constant UNDERPAY_TOLERANCE = 2000;

  DepositSubsidy internal sm;
  address internal payer;

  bytes internal firstUsdcIdleDaiIntent;
  address internal firstUsdcIdleDaiSipa;
  bytes internal usdcIdleDaiIntent;
  DepositSIPA internal usdcIdleDaiSipa;
  bytes internal usdtIdleDaiIntent;
  DepositSIPA internal usdtIdleDaiSipa;

  function setUp() public override {
    super.setUp();
    sm = new DepositSubsidy(
      OWNER,
      address(portal),
      IOperationExecutor(address(operationExecutor)),
      CHAINLINK_ETH_USD,
      sipaFactory,
      SweepGasCeilings.initial()
    );
    _dealDai(address(sm), 1_000_000 ether);
    vm.prank(OWNER);
    sm.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, 0);
    vm.fee(PRICED_BASEFEE);
    vm.txGasPrice(PRICED_BASEFEE);

    payer = makeAddr("payer");
    _dealDai(payer, 1);

    _warmInbox(8);

    firstUsdcIdleDaiIntent = _depositIntent("first.idleDai.usdc");
    firstUsdcIdleDaiSipa = _predictDepositSIPA(firstUsdcIdleDaiIntent);
    deal(address(USDC), firstUsdcIdleDaiSipa, STABLE_DEPOSIT);
    _dealDai(firstUsdcIdleDaiSipa, DEPOSIT);

    usdcIdleDaiIntent = _depositIntent("idleDai.usdc");
    usdcIdleDaiSipa = _sweptDepositSIPA(usdcIdleDaiIntent);
    deal(address(USDC), address(usdcIdleDaiSipa), STABLE_DEPOSIT);
    _dealDai(address(usdcIdleDaiSipa), DEPOSIT);

    usdtIdleDaiIntent = _depositIntent("idleDai.usdt");
    usdtIdleDaiSipa = _sweptDepositSIPA(usdtIdleDaiIntent);
    deal(address(USDT), address(usdtIdleDaiSipa), STABLE_DEPOSIT);
    _dealDai(address(usdtIdleDaiSipa), DEPOSIT);
  }

  function test_GivenAFirstUsdcSweepOfASipaWithIdleDai_ThenItIsPricedAtMostAtTheTransactionGas() external {
    (uint256 txGas, uint256 priced) = _relayFrom(firstUsdcIdleDaiSipa, _deployCd(USDC, firstUsdcIdleDaiIntent));
    console2.log("first USDC sweep with idle DAI: tx gas", txGas, "priced", priced);
    assertLe(priced, txGas, "the subsidy priced more gas than the transaction used: a self-relay farms it");
  }

  function test_GivenAUsdcResweepOfASipaWithIdleDai_ThenItIsPricedAtTheTransactionGas() external {
    (uint256 txGas, uint256 priced) =
      _relayFrom(address(usdcIdleDaiSipa), _resweepCd(usdcIdleDaiSipa, USDC, usdcIdleDaiIntent));
    console2.log("USDC resweep with idle DAI: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }

  function test_GivenAUsdtResweepOfASipaWithIdleDai_ThenItIsPricedAtTheTransactionGas() external {
    (uint256 txGas, uint256 priced) =
      _relayFrom(address(usdtIdleDaiSipa), _resweepCd(usdtIdleDaiSipa, USDT, usdtIdleDaiIntent));
    console2.log("USDT resweep with idle DAI: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }

  function _assertPricedAtTheTransactionGas(uint256 _txGas, uint256 _priced) internal pure {
    assertLe(_priced, _txGas, "the subsidy priced more gas than the transaction used: a self-relay farms it");
    assertGe(_priced + UNDERPAY_TOLERANCE, _txGas, "the subsidy priced well below the transaction gas");
  }

  function _relayFrom(address _sipa, bytes memory _inner) internal returns (uint256 txGas, uint256 priced) {
    bytes memory outer = abi.encodeCall(OperationExecutor.execute, (address(sm), _inner, DAI_TOKEN, 0, 0, 0));
    _coolAll(_sipa);
    VmCooling(address(vm)).cool(payer);
    vm.prank(payer, payer);
    (bool ok, bytes memory ret) = address(operationExecutor).call(outer);
    require(ok, "relay reverted");
    txGas = RelayerTransaction.lastTxGas(outer);
    uint256 subsidy = abi.decode(ret, (uint256)) - DEPOSIT_SWEEP_TIP;
    priced = (subsidy * 1e18) / (PRICED_BASEFEE * _chainlinkTokenWeiPerEth());
  }

  function _resweepCd(DepositSIPA _sipa, IERC20 _token, bytes memory _intent) internal view returns (bytes memory) {
    return abi.encodeCall(
      DepositSubsidy.sweepForSubsidy, (ISIPA(address(_sipa)), address(_token), address(operationExecutor), _intent, "")
    );
  }

  function _deployCd(IERC20 _token, bytes memory _intent) internal view returns (bytes memory) {
    return abi.encodeCall(
      DepositSubsidy.deployAndSweepForSubsidy,
      (
        forwardingTable,
        Intents.DEPOSIT,
        _recoveryCommitment("recovery"),
        true,
        address(_token),
        address(operationExecutor),
        _intent,
        bytes("")
      )
    );
  }

  function _depositIntent(bytes32 _salt) internal pure returns (bytes memory) {
    return abi.encode(_field(_salt));
  }

  function _depositSIPA(bytes memory _intent) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        address(depositSIPAImplementation),
        keccak256(_intent),
        _recoveryCommitment("recovery"),
        ROLLUP_VERSION,
        true,
        forwardingTable
      )
    );
  }

  function _sweptDepositSIPA(bytes memory _intent) internal returns (DepositSIPA sipa) {
    sipa = _depositSIPA(_intent);
    _dealDai(address(sipa), DEPOSIT);
    sipa.sweep(address(DAI), payer, _intent, "");
  }

  function _predictDepositSIPA(bytes memory _intent) internal view returns (address) {
    return sipaFactory.predictSIPA(
      address(depositSIPAImplementation),
      keccak256(_intent),
      _recoveryCommitment("recovery"),
      ROLLUP_VERSION,
      true,
      forwardingTable
    );
  }

  function _warmInbox(uint256 _n) internal {
    DepositSIPA s = _depositSIPA(_depositIntent("inboxWarm"));
    for (uint256 i = 0; i < _n; i++) {
      _dealDai(address(s), DEPOSIT);
      s.sweep(address(DAI), payer, _depositIntent("inboxWarm"), "");
    }
  }

  function _coolAll(address _sipa) internal {
    address[17] memory a = [
      _sipa,
      address(sipaFactory),
      address(depositSIPAImplementation),
      address(portal),
      address(forwardingTable),
      address(wiredInbox),
      address(rollup),
      address(registry),
      address(DAI),
      address(sm),
      address(CHAINLINK_ETH_USD),
      chainlinkAggregator,
      address(operationExecutor),
      address(USDC),
      address(uint160(uint256(vm.load(address(USDC), USDC_IMPLEMENTATION_SLOT)))),
      address(USDT),
      address(THREE_POOL)
    ];
    for (uint256 i = 0; i < a.length; i++) {
      VmCooling(address(vm)).cool(a[i]);
    }
  }
}
