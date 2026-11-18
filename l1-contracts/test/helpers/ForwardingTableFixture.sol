// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {ForwardingTable} from "@periphery/ForwardingTable.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {SIPAFactories} from "@test/helpers/SIPAFactories.sol";

uint128 constant DEPOSIT_SWEEP_TIP = 25e16;
uint128 constant REGISTRATION_SWEEP_TIP = 5e17;
uint128 constant ADD_PASSKEY_SWEEP_TIP = 35e16;

library ForwardingTableFixture {
  function standardFees(SIPAFactories memory factories)
    internal
    pure
    returns (IForwardingTable.FactoryFees[] memory fees)
  {
    fees = new IForwardingTable.FactoryFees[](3);
    fees[0] = IForwardingTable.FactoryFees({
      sipaFactory: address(factories.deposit), beneficiaryFee: 0, sweepTip: DEPOSIT_SWEEP_TIP
    });
    fees[1] = IForwardingTable.FactoryFees({
      sipaFactory: address(factories.registration), beneficiaryFee: 0, sweepTip: REGISTRATION_SWEEP_TIP
    });
    fees[2] = IForwardingTable.FactoryFees({
      sipaFactory: address(factories.addPasskey), beneficiaryFee: 0, sweepTip: ADD_PASSKEY_SWEEP_TIP
    });
  }

  function standardRows(IOxidePortal portal, SIPAFactories memory factories)
    internal
    view
    returns (IForwardingTable.InitialRow[] memory rows)
  {
    rows = new IForwardingTable.InitialRow[](1);
    rows[0] = IForwardingTable.InitialRow({
      token: address(portal.UNDERLYING()), portal: portal, factories: standardFees(factories)
    });
  }

  function args(address owner, uint256 rollupVersion, address beneficiary, IForwardingTable.InitialRow[] memory rows)
    internal
    pure
    returns (IForwardingTable.ConstructorArgs memory)
  {
    return IForwardingTable.ConstructorArgs({
      owner: owner, rollupVersion: rollupVersion, beneficiary: beneficiary, rows: rows
    });
  }

  function deployWithoutRows(uint256 rollupVersion, address beneficiary) internal returns (ForwardingTable) {
    return new ForwardingTable(args(address(this), rollupVersion, beneficiary, new IForwardingTable.InitialRow[](0)));
  }

  function listAndHandOver(
    ForwardingTable table,
    IOxidePortal portal,
    IForwardingTable.FactoryFees[] memory fees,
    address owner
  ) internal {
    table.addRow(address(portal.UNDERLYING()), portal, fees);
    table.transferOwnership(owner);
  }

  function deploy(address owner, IOxidePortal portal, address beneficiary, IForwardingTable.FactoryFees[] memory fees)
    internal
    returns (ForwardingTable)
  {
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](1);
    rows[0] = IForwardingTable.InitialRow({token: address(portal.UNDERLYING()), portal: portal, factories: fees});
    return new ForwardingTable(args(owner, portal.ROLLUP_VERSION(), beneficiary, rows));
  }
}
