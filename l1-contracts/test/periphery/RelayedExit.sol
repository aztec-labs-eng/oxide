// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";

import {StablecoinWithdrawalSubsidy} from "@periphery/StablecoinWithdrawalSubsidy.sol";

import {RelayedWithdrawal} from "@test/periphery/RelayedWithdrawal.sol";

abstract contract PricedExitAssertions is Test {
  uint256 internal constant PRICED_EXIT_TOLERANCE = 2000;

  function _assertPaysItsGas(string memory _label, uint256 _txGas, uint256 _priced) internal pure {
    console2.log(_label, "tx gas", _txGas);
    console2.log(_label, "priced", _priced);
    assertLe(_priced, _txGas, "the subsidy pays more gas than the relayer's transaction uses: a relayer farms it");
    assertGe(_priced + PRICED_EXIT_TOLERANCE, _txGas, "the subsidy pays less gas than a relayer spends on this exit");
  }
}

abstract contract RelayedExit is RelayedWithdrawal {
  function _setupOutbox() internal virtual override {
    wiredOutbox = IOutbox(address(new Outbox(address(rollup), ROLLUP_VERSION)));
  }

  function setUp() public virtual override {
    stablecoinWithdrawalFee = 0.1 ether;
    super.setUp();
    underlying.mint(address(stablecoinWithdrawalSubsidy), 1_000_000 ether);
    vm.prank(OWNER);
    stablecoinWithdrawalSubsidy.setPricing(
      StablecoinWithdrawalSubsidy.Pricing({startPriceWei: 0, maxSubsidy: 1000 ether})
    );
    _fundRelayAccounts();
    vm.fee(RELAY_GAS_PRICE);
    vm.txGasPrice(RELAY_GAS_PRICE);
  }

  function _fund(address _to, uint256 _amount) internal virtual override {
    underlying.mint(_to, _amount);
  }

  function _payoutToken() internal view virtual override returns (IERC20) {
    return IERC20(address(underlying));
  }
}
