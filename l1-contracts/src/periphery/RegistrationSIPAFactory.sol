// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPAFactoryBase} from "./SIPAFactoryBase.sol";
import {RegistrationSIPA} from "./RegistrationSIPA.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";

contract RegistrationSIPAFactory is SIPAFactoryBase {
  constructor(INameRegistry nameRegistry, IForwardingTable table)
    SIPAFactoryBase(address(new RegistrationSIPA(nameRegistry, table)), table)
  {}
}
