// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

interface IForwardingTable {
  struct FactoryFees {
    address sipaFactory;
    uint128 beneficiaryFee;
    uint128 sweepTip;
  }

  struct InitialRow {
    address token;
    IOxidePortal portal;
    FactoryFees[] factories;
  }

  struct ConstructorArgs {
    address owner;
    uint256 rollupVersion;
    address beneficiary;
    InitialRow[] rows;
  }

  event RowAdded(address indexed token, address indexed portal, FactoryFees[] factories);

  event FactoriesAdded(address indexed token, FactoryFees[] factories);

  event BeneficiaryUpdated(address indexed previous, address indexed current);

  function ROLLUP_VERSION() external view returns (uint256);

  function $beneficiary() external view returns (address);

  function rowFor(address _token, address _sipaFactory)
    external
    view
    returns (IOxidePortal portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip);

  function addRow(address _token, IOxidePortal _portal, FactoryFees[] calldata _factories) external;

  function addFactories(address _token, FactoryFees[] calldata _factories) external;

  function setBeneficiary(address _beneficiary) external;
}
