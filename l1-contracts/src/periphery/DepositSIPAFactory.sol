// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPAFactoryBase} from "./SIPAFactoryBase.sol";
import {DepositSIPA} from "./DepositSIPA.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";

contract DepositSIPAFactory is SIPAFactoryBase {
  constructor(IForwardingTable table) SIPAFactoryBase(address(new DepositSIPA(table)), table) {}
}
