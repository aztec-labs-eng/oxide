// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSIPAFactory} from "@periphery/DepositSIPAFactory.sol";
import {RegistrationSIPAFactory} from "@periphery/RegistrationSIPAFactory.sol";
import {AddPasskeySIPAFactory} from "@periphery/AddPasskeySIPAFactory.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {INamePortal} from "@periphery/interfaces/INamePortal.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";

struct SIPAFactories {
  DepositSIPAFactory deposit;
  RegistrationSIPAFactory registration;
  AddPasskeySIPAFactory addPasskey;
}

library SIPAFactoriesLib {
  function deploy(
    INameRegistry nameRegistry,
    IOxideAccountFactory accountFactory,
    INamePortal namePortal,
    IForwardingTable table
  ) internal returns (SIPAFactories memory factories) {
    factories.deposit = new DepositSIPAFactory(table);
    factories.registration = new RegistrationSIPAFactory(accountFactory, nameRegistry, namePortal, table);
    factories.addPasskey = new AddPasskeySIPAFactory(accountFactory, nameRegistry, namePortal, table);
  }
}
