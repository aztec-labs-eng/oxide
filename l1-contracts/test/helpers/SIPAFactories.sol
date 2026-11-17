// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSIPAFactory} from "@periphery/DepositSIPAFactory.sol";
import {RegistrationSIPAFactory} from "@periphery/RegistrationSIPAFactory.sol";
import {AddPasskeySIPAFactory} from "@periphery/AddPasskeySIPAFactory.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {INamePortal} from "@periphery/interfaces/INamePortal.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";

struct SIPAFactories {
  DepositSIPAFactory deposit;
  RegistrationSIPAFactory registration;
  AddPasskeySIPAFactory addPasskey;
}

library SIPAFactoriesLib {
  function deploy(INameRegistry nameRegistry, IOxideAccountFactory accountFactory, INamePortal namePortal)
    internal
    returns (SIPAFactories memory factories)
  {
    factories.deposit = new DepositSIPAFactory();
    factories.registration = new RegistrationSIPAFactory(nameRegistry);
    factories.addPasskey = new AddPasskeySIPAFactory(accountFactory, nameRegistry, namePortal);
  }
}
