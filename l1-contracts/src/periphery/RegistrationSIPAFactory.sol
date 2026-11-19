// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPAFactoryBase} from "./SIPAFactoryBase.sol";
import {RegistrationSIPA} from "./RegistrationSIPA.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {INamePortal} from "./interfaces/INamePortal.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";

contract RegistrationSIPAFactory is SIPAFactoryBase {
  constructor(
    IOxideAccountFactory accountFactory,
    INameRegistry nameRegistry,
    INamePortal namePortal,
    IForwardingTable table
  ) SIPAFactoryBase(address(new RegistrationSIPA(accountFactory, nameRegistry, namePortal, table))) {}
}
