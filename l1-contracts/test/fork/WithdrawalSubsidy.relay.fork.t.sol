// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {WithdrawalSubsidy} from "@periphery/WithdrawalSubsidy.sol";
import {IOperationExecutor} from "@periphery/interfaces/IOperationExecutor.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {DaiRelayForkFixture} from "@test/fork/DaiRelayForkFixture.sol";
import {RelayedWithdrawal} from "@test/periphery/RelayedWithdrawal.sol";
import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {RegistrationTestBase} from "@test/periphery/registration/RegistrationTestBase.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";

contract WithdrawalSubsidyRelayForkTest is DaiRelayForkFixture, RelayedWithdrawal {
  function setUp() public override(OxidePortalBase, DaiRelayForkFixture) {
    fpcFundingCut = 0.1 ether;
    DaiRelayForkFixture.setUp();
    plainWithdrawalExecutor = new PlainWithdrawalExecutor(address(portal));
    withdrawalSubsidy = new WithdrawalSubsidy(
      OWNER,
      address(portal),
      address(plainWithdrawalExecutor),
      IOperationExecutor(address(operationExecutor)),
      CHAINLINK_ETH_USD
    );
    _dealDai(address(withdrawalSubsidy), 1_000_000 ether);
    vm.prank(OWNER);
    withdrawalSubsidy.setFlowPricing(
      IExecutor.Flow.Withdrawal, WithdrawalSubsidy.FlowPricing({startPriceWei: 0, maxSubsidy: 1000 ether})
    );
    _fundRelayAccounts();
    vm.fee(RELAY_GAS_PRICE);
    vm.txGasPrice(RELAY_GAS_PRICE);
  }

  function test_GivenAWithdrawalRelayedOnMainnetDaiAndChainlink_ThenTheSubsidyPaysItsGas()
    external
    givenTeeIsRegistered("tee")
  {
    (uint256 txGas, uint256 priced) = _relayWithdrawalAtDepth(RELAYED_WITHDRAWAL_PATH_DEPTH);
    assertLe(priced, txGas, "the subsidy pays more gas than a mainnet relay uses");
    assertGe(priced + EXIT_PRICING_TOLERANCE, txGas, "the subsidy pays less gas than a mainnet relay uses");
  }

  function _fund(address _to, uint256 _amount) internal override {
    _dealDai(_to, _amount);
  }

  function _payoutToken() internal pure override returns (IERC20) {
    return DAI_TOKEN;
  }

  function _feedAccounts() internal view override returns (address[] memory accounts) {
    accounts = new address[](2);
    accounts[0] = address(CHAINLINK_ETH_USD);
    accounts[1] = chainlinkAggregator;
  }

  function _setupInbox() internal override(OxidePortalBase, DaiRelayForkFixture) {
    DaiRelayForkFixture._setupInbox();
  }

  function _setupOutbox() internal override(OxidePortalBase, DaiRelayForkFixture) {
    DaiRelayForkFixture._setupOutbox();
  }

  function _deployAccountFactory()
    internal
    override(OxidePortalBase, DaiRelayForkFixture)
    returns (IOxideAccountFactory)
  {
    return DaiRelayForkFixture._deployAccountFactory();
  }
}
