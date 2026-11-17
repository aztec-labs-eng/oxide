// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {ISIPAFactory} from "@periphery/interfaces/ISIPAFactory.sol";
import {SIPAFactories} from "@test/helpers/SIPAFactories.sol";

uint256 constant SWEEP_GAS_DEPOSIT_CEILING = 278_000;
uint256 constant SWEEP_GAS_REGISTRATION_CEILING = 855_000;
uint256 constant SWEEP_GAS_ADD_PASSKEY_CEILING = 820_000;

library SweepGasCeilings {
  function initial(SIPAFactories memory factories)
    internal
    pure
    returns (DepositSubsidy.SweepGasCeiling[] memory ceilings)
  {
    ceilings = new DepositSubsidy.SweepGasCeiling[](3);
    ceilings[0] = DepositSubsidy.SweepGasCeiling({sipaFactory: factories.deposit, gas: SWEEP_GAS_DEPOSIT_CEILING});
    ceilings[1] =
      DepositSubsidy.SweepGasCeiling({sipaFactory: factories.registration, gas: SWEEP_GAS_REGISTRATION_CEILING});
    ceilings[2] =
      DepositSubsidy.SweepGasCeiling({sipaFactory: factories.addPasskey, gas: SWEEP_GAS_ADD_PASSKEY_CEILING});
  }

  function gasOf(DepositSubsidy subsidy, ISIPAFactory sipaFactory) internal view returns (uint256) {
    (, uint248 gas) = subsidy.$sweepGasCeilings(sipaFactory);
    return gas;
  }

  function isListed(DepositSubsidy subsidy, ISIPAFactory sipaFactory) internal view returns (bool listed) {
    (listed,) = subsidy.$sweepGasCeilings(sipaFactory);
  }
}
