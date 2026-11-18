// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPAFactoryBase} from "./SIPAFactoryBase.sol";
import {AddPasskeySIPA} from "./AddPasskeySIPA.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {INamePortal} from "./interfaces/INamePortal.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";

contract AddPasskeySIPAFactory is SIPAFactoryBase {
  constructor(
    IOxideAccountFactory accountFactory,
    INameRegistry nameRegistry,
    INamePortal namePortal,
    IForwardingTable table
  ) SIPAFactoryBase(address(new AddPasskeySIPA(accountFactory, nameRegistry, namePortal, table)), table) {}
}
